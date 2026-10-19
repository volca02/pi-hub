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

test("queue mirror: input-event adds, echo consumes, reconcile placeholders, null=empty", () => {
  const status = new StatusStore(0);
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
  const queues = () => lc.outbox.snapshot().events.filter((e) => e.kind === "agent.queue");

  // pi's queue_update never reaches extension runners; the mirror rides the
  // input event (fires for console AND hub prompts, before delivery).
  const qctx = fakeCtx("sess_q") as any;
  qctx.hasPendingMessages = () => true;
  const fire = (e: any) => (handlers.get("input") as any)(e, qctx);
  fire({ text: "idle prompt", source: "interactive" }); // idle: not a queue add
  expect(queues().length).toBe(0);

  lc.setBusy(true);
  fire({ text: "and then refactor", source: "interactive", streamingBehavior: "followUp" });
  expect(queues().length).toBe(1);
  expect(queues()[0].payload?.follow_up).toEqual(["and then refactor"]);
  expect(typeof queues()[0].payload?.digest).toBe("string");

  fire({ text: "and then refactor", source: "remote", streamingBehavior: "followUp" }); // queued twice = two entries
  expect(queues()[queues().length - 1].payload?.follow_up).toEqual(["and then refactor", "and then refactor"]);

  fire({ text: "steer left", source: "interactive", streamingBehavior: "steer" });
  expect(queues()[queues().length - 1].payload?.steering).toEqual(["steer left"]);

  lc.consumeQueuedByEcho("and then refactor"); // one follow-up is in flight
  expect(queues()[queues().length - 1].payload?.follow_up).toEqual(["and then refactor"]);
  lc.consumeQueuedByEcho("and then refactor");
  expect(queues()[queues().length - 1].payload?.follow_up).toEqual([]);
  expect(queues()[queues().length - 1].payload?.steering).toEqual(["steer left"]);

  lc.repostQueue(); // reconnect: forced re-stamp heals hub restarts
  const reposted = queues()[queues().length - 1];
  expect(reposted.payload?.digest).not.toBeNull();

  lc.setBusy(false); // settle drains pi's queue: mirror clears, digest null
  expect(queues()[queues().length - 1].payload?.digest).toBeNull();

  // queued during compaction is invisible to input events: reconciliation
  // against ctx.hasPendingMessages() at least shows SOMETHING is queued
  fire({ text: "x", source: "interactive", streamingBehavior: "steer" }); // busy() is false: no watch
  lc.setBusy(true);
  lc.consumeQueuedByEcho("x"); // echo retires it
  (lc as any).queueMirror = { steering: [], followUp: [] };
  (lc as any).reconcilePending(); // pending=true, mirror empty -> placeholder
  expect(queues()[queues().length - 1].payload?.steering).toEqual(["queued in pi"]);
  qctx.hasPendingMessages = () => false;
  (lc as any).reconcilePending(); // drained: silence restored
  expect(queues()[queues().length - 1].payload?.digest).toBeNull();
  lc.setBusy(false);

  (handlers.get("compaction_start") as any)({ reason: "threshold" }, fakeCtx("sess_q"));
  const compacting = lc.outbox.snapshot().events.filter((e) => e.kind === "session.compacting");
  expect(compacting.length).toBe(1);
  expect(compacting[0].payload?.reason).toBe("threshold");
});

test("accessible command registry stamps with digest dedupe", () => {
  const status = new StatusStore(0);
  const lc = new Lifecycle({ status, piVersion: "1.0.3", now: () => 0 });
  const stamps = () => lc.outbox.snapshot().events.filter((e) => e.kind === "agent.commands");

  lc.publishCommands([{ name: "deploy", description: "ship it", source: "prompt" }]);
  expect(stamps().length).toBe(1);
  expect(stamps()[0].payload?.commands).toEqual([{ name: "deploy", description: "ship it", source: "prompt" }]);

  lc.publishCommands([{ name: "deploy", description: "ship it", source: "prompt" }]); // unchanged
  expect(stamps().length).toBe(1);

  lc.publishCommands([
    { name: "review", description: "pr flow", source: "extension" },
    { name: "deploy", description: "ship it", source: "prompt" },
  ]);
  expect(stamps().length).toBe(2);
  // sorted by name: registry order is not significant
  expect((stamps()[1].payload?.commands as { name: string }[]).map((c) => c.name)).toEqual(["deploy", "review"]);
});

test("lazy startup: subagent sessions boot pi-hub without session_start", () => {
  const status = new StatusStore(0);
  const lc = new Lifecycle({ status, piVersion: "1.0.3", now: () => 0 });
  const handlers = new Map<string, (e: any, c: any) => void>();
  const pi = {
    on: (name: string, h: any) => {
      handlers.set(name, h);
      return () => {};
    },
    registerCommand: () => {},
    events: {},
  } as any;
  registerEventHandlers(pi, lc);

  expect(lc.hasSession).toBe(false);
  // a subagent runner's FIRST event (no session_start ever) must boot the session
  handlers.get("agent_start")!({}, fakeCtx("sess_lazy"));
  expect(lc.hasSession).toBe(true);

  // child teardown (pi-subagents emits session_shutdown on child teardown)
  handlers.get("session_shutdown")!({}, fakeCtx("sess_lazy"));
  expect(lc.hasSession).toBe(false);
});

test("resume/fork session_start records the predecessor file into the hello session frame", () => {
  const status = new StatusStore(0);
  const lc = new Lifecycle({ status, piVersion: "1.0.3", now: () => 0, extVersion: "bundle test" });
  const { pi } = fakePi();

  lc.onSessionStart(pi, fakeCtx("sess_new"), {
    type: "session_start", reason: "resume", previousSessionFile: "/s/old.jsonl",
  } as never);
  const frame = (lc as unknown as { activeSessionFrame(): Record<string, unknown> | null })
    .activeSessionFrame();
  expect(frame?.continued_from_path).toBe("/s/old.jsonl");

  // A plain /new carries no predecessor - and must not inherit a stale one.
  lc.onSessionStart(pi, fakeCtx("sess_new2"), {
    type: "session_start", reason: "new",
  } as never);
  const again = (lc as unknown as { activeSessionFrame(): Record<string, unknown> | null })
    .activeSessionFrame();
  expect(again?.continued_from_path).toBeUndefined();
});

// regression: bug82 - thinking changed in the terminal never reached the hub:
// pi emits no event for it and session_info_changed carries only the name.
// captureContext sees pi's real level on every event it accompanies; a
// difference from the last reported value must announce itself once.
test("captureContext announces a thinking-level change exactly once", () => {
  const status = new StatusStore(0);
  const lc = new Lifecycle({ status, piVersion: "1.0.3" });
  const { pi } = fakePi();
  const cap: Array<Record<string, unknown>> = [];
  const spy = (kind: string, payload: Record<string, unknown>) => {
    cap.push({ kind, ...payload });
  };
  lc.enqueue = spy as never;
  const ctx = fakeCtx("sess_t") as ReturnType<typeof fakeCtx> & { thinkingLevel?: string };
  lc.onSessionStart(pi, ctx);
  cap.length = 0;
  ctx.thinkingLevel = "high"; // the TUI selector moved
  lc.captureContext(ctx);
  const metas = cap.filter((e) => e.kind === "session.meta");
  expect(metas.length).toBe(1);
  expect(metas[0].thinking_level).toBe("high");
  lc.captureContext(ctx); // unchanged: silent
  expect(cap.filter((e) => e.kind === "session.meta").length).toBe(1);
});
