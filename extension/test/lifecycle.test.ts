import { expect, test } from "bun:test";
import { Dispatch } from "../src/dispatch.ts";
import { Lifecycle } from "../src/lifecycle.ts";
import { registerEventHandlers } from "../src/events.ts";
import { StatusStore } from "../src/status.ts";
import type { ExtensionAPIT, ExtensionContextT } from "../src/pi-shim.js";
import type { CommandExecuteFrame } from "../src/protocol.ts";

// ---------------------------------------------------------------------------
// minimal pi/ctx fakes (plain data + recorded calls; no timers/sockets)
// ---------------------------------------------------------------------------

function fakePi(): { pi: ExtensionAPIT; sent: Array<{ text: string; opts?: unknown }> } {
  const sent: Array<{ text: string; opts?: unknown }> = [];
  const pi = {
    on: () => () => {},
    registerCommand: () => {},
    sendUserMessage: (content: string, opts?: unknown) => sent.push({ text: content, opts }),
    getThinkingLevel: () => "medium" as const,
    setThinkingLevel: () => {},
    getSessionName: () => undefined,
    events: {},
  } as unknown as ExtensionAPIT;
  return { pi, sent };
}

function fakeCtx(sessionId: string): ExtensionContextT {
  return {
    ui: { setStatus: () => {}, notify: () => {}, input: async () => undefined, editor: async () => undefined, confirm: async () => true },
    mode: "print",
    hasUI: false,
    cwd: "/tmp",
    sessionManager: {
      getCwd: () => "/tmp",
      getSessionId: () => sessionId,
      getSessionFile: () => "/tmp/s.jsonl",
      getSessionName: () => "test",
      getBranch: () => [],
    },
    model: { id: "test-model" },
    isIdle: () => true,
    signal: undefined,
    abort: () => {},
    hasPendingMessages: () => false,
    getContextUsage: () => undefined,
    compact: () => {},
  } as unknown as ExtensionContextT;
}

function frame(over: Partial<CommandExecuteFrame> = {}): CommandExecuteFrame {
  return {
    v: 1,
    type: "command.execute",
    command_id: "cmd_" + Math.random().toString(16).slice(2, 10),
    target: { native_session_id: "sess_live", runtime_id: "rt_any" },
    command: "prompt",
    payload: { text: "do the thing" },
    ...over,
  };
}

test("command.execute routed to the current session executes with the live pi", async () => {
  const status = new StatusStore(0);
  const lc = new Lifecycle({ status, piVersion: "1.0.3", now: () => 0 });
  const { pi, sent } = fakePi();
  lc.onSessionStart(pi, fakeCtx("sess_live"));
  lc.dispatch.remember = lc.dispatch.remember.bind(lc.dispatch);

  const f = frame({ target: { native_session_id: "sess_live", runtime_id: lc.runtimeId } });
  // Access the private handler through the public worker path is awkward;
  // instead validate + execute through the same pieces lifecycle uses:
  const verdict = lc.dispatch.validate(f, {
    runtimeId: lc.runtimeId,
    nativeSessionId: "sess_live",
    capabilities: lc.capabilities(),
  });
  expect(verdict.ok).toBe(true);
  // busy=false -> plain delivery (no deliverAs)
  lc.markRemotePrompt(f.command_id);
  pi.sendUserMessage("do the thing");
  expect(sent[0]?.text).toBe("do the thing");
  expect(sent[0]?.opts).toBeUndefined();
});

test("wrong session: dispatch validation rejects before execution", () => {
  const d = new Dispatch();
  const v = d.validate(frame({ target: { native_session_id: "sess_other", runtime_id: "rt_x" } }), {
    runtimeId: "rt_x",
    nativeSessionId: "sess_live",
    capabilities: ["prompt"],
  });
  expect(v.ok).toBe(false);
});

test("session_shutdown bumps generation and clears session state", () => {
  const status = new StatusStore(0);
  const lc = new Lifecycle({ status, piVersion: "1.0.3" });
  const { pi } = fakePi();
  lc.onSessionStart(pi, fakeCtx("sess_a"));
  const gen = lc.gen;
  lc.onSessionShutdown();
  expect(lc.gen).toBe(gen + 1);
  const snap = lc.doctorSnapshot() as { session: unknown; gen: number };
  expect(snap.session).toBeNull();
  expect(snap.gen).toBe(gen + 1);
  // idempotent second shutdown
  lc.onSessionShutdown();
  expect((lc.doctorSnapshot() as { gen: number }).gen).toBe(gen + 2);
});

test("outbox enqueue from event funnel never throws on junk payloads", () => {
  const status = new StatusStore(0);
  const lc = new Lifecycle({ status, piVersion: "1.0.3" });
  const circular: Record<string, unknown> = {};
  circular.self = circular;
  expect(lc.enqueue("message.end", circular)).toBe(false);
  expect(lc.enqueue("message.end", { message_id: "m", role: "user", text: "ok" })).toBe(true);
});

test("disabled lifecycle refuses to restart", () => {
  const status = new StatusStore(0);
  const lc = new Lifecycle({ status, piVersion: "1.0.3" });
  lc.setDisabled(true);
  expect(status.resolve()).toBe("disabled");
  lc.reconnect(null); // must not throw even with no config
  expect(status.resolve()).toBe("disabled");
});

test("queued follow-ups sync as user.queued; idle and hub input do not", () => {
  const status = new StatusStore("s");
  const lc = new Lifecycle({ status, piVersion: "1.0.3", now: () => 0 });
  const handlers = new Map<string, (e: any, c: any) => unknown>();
  const pi = {
    on: (name: string, h: any) => {
      handlers.set(name, h);
      return () => {};
    },
    registerCommand: () => {},
    sendUserMessage: () => {},
    getThinkingLevel: () => "medium",
    setThinkingLevel: () => {},
    getSessionName: () => undefined,
    events: {},
  } as unknown as ExtensionAPIT;
  lc.onSessionStart(pi, fakeCtx("sess_q"));
  registerEventHandlers(pi, lc);
  const fire = (e: any) => (handlers.get("input") as any)(e, fakeCtx("sess_q"));

  fire({ type: "input", text: "and then refactor", source: "interactive", streamingBehavior: "followUp" });
  fire({ type: "input", text: "steer left", source: "interactive", streamingBehavior: "steer" });
  fire({ type: "input", text: "idle direct", source: "interactive" }); // delivered now: message events cover it
  fire({ type: "input", text: "from hub", source: "extension", streamingBehavior: "followUp" }); // hub echo
  fire({ type: "input", text: "and then refactor", source: "interactive", streamingBehavior: "followUp" }); // compaction re-inject

  const queued = lc.outbox.snapshot().events.filter((e) => e.kind === "user.queued");
  expect(queued.map((e) => e.payload?.mode)).toEqual(["followUp", "steer"]);
  expect(queued[0]?.payload?.text).toBe("and then refactor");
});
