import { expect, test } from "bun:test";
import { CommandExecutor, Dispatch } from "../src/dispatch.ts";
import type { CommandExecuteFrame } from "../src/protocol.ts";

function frame(over: Partial<CommandExecuteFrame> = {}): CommandExecuteFrame {
  return {
    v: 1,
    type: "command.execute",
    command_id: "cmd_" + Math.random().toString(16).slice(2, 10),
    target: { installation_id: "inst_1", native_session_id: "sess_1", runtime_id: "rt_1" },
    command: "prompt",
    payload: { text: "hello" },
    ...over,
  };
}

const vctx = { runtimeId: "rt_1", nativeSessionId: "sess_1", capabilities: ["prompt", "interrupt", "compact", "set_thinking"] };

test("valid prompt command passes validation", () => {
  const d = new Dispatch();
  expect(d.validate(frame(), vctx)).toEqual({ ok: true });
});

test("wrong session is rejected", () => {
  const d = new Dispatch();
  const v = d.validate(frame({ target: { native_session_id: "other", runtime_id: "rt_1" } }), vctx);
  expect(v.ok).toBe(false);
  expect((v as { reason: string }).reason).toContain("session");
});

test("wrong runtime is rejected", () => {
  const d = new Dispatch();
  const v = d.validate(frame({ target: { native_session_id: "sess_1", runtime_id: "rt_other" } }), vctx);
  expect(v.ok).toBe(false);
  expect((v as { reason: string }).reason).toContain("runtime");
});

test("unsupported capability is rejected (session_switch/new_session never advertised)", () => {
  const d = new Dispatch();
  for (const cmd of ["new_session", "switch_session", "set_model"]) {
    const v = d.validate(frame({ command: cmd, payload: {} }), vctx);
    expect(v.ok).toBe(false);
    expect((v as { reason: string }).reason).toContain("unsupported");
  }
});

test("dedup: same command_id twice is rejected the second time", () => {
  const d = new Dispatch();
  const f = frame({ command_id: "cmd_dup" });
  expect(d.validate(f, vctx).ok).toBe(true);
  const v = d.validate(f, vctx);
  expect(v.ok).toBe(false);
  expect((v as { reason: string }).reason).toContain("duplicate");
});

test("dedup set is bounded", () => {
  const d = new Dispatch();
  for (let i = 0; i < 1200; i++) d.validate(frame({ command_id: `cmd_${i}` }), vctx);
  expect(d.seenCount()).toBeLessThanOrEqual(1000);
});

test("payload validation: prompt needs text, set_thinking needs level", () => {
  const d = new Dispatch();
  expect(d.validate(frame({ payload: {} }), vctx).ok).toBe(false);
  expect(d.validate(frame({ command: "set_thinking", payload: {} }), vctx).ok).toBe(false);
  expect(d.validate(frame({ command: "set_thinking", payload: { level: "high" } }), vctx).ok).toBe(true);
  expect(d.validate(frame({ command: "interrupt", payload: {} }), vctx).ok).toBe(true);
});

test("missing current session rejects every command (never switch to satisfy)", () => {
  const d = new Dispatch();
  expect(d.validate(frame(), { ...vctx, nativeSessionId: "" }).ok).toBe(false);
});

// regression: bug60 - steering a generating session from the hub
test("busy prompts honor deliver_as: steer injects, absent queues behind", async () => {
  const sent: Array<{ text: string; opts: unknown }> = [];
  const executor = (busy: boolean) =>
    new CommandExecutor({
      pi: {
        sendUserMessage: (text: string, opts?: unknown) => sent.push({ text, opts }),
        interrupt: () => {},
        compact: async () => {},
        setThinkingLevel: () => {},
        getThinkingLevel: () => "off",
        getSessionName: () => undefined,
      } as never,
      lifecycle: {
        getCurrentCtx: () => null,
        markRemotePrompt: () => {},
        isBusy: () => busy,
        runtimeId: "rt_1",
      } as never,
      sendStatus: () => {},
    });
  await executor(true).execute(frame({ payload: { text: "left" } }));
  expect(sent[0].opts).toEqual({ deliverAs: "followUp" });
  await executor(true).execute(frame({ payload: { text: "now", deliver_as: "steer" } }));
  expect(sent[1].opts).toEqual({ deliverAs: "steer" });
  await executor(true).execute(frame({ payload: { text: "huh", deliver_as: "banana" } }));
  expect(sent[2].opts).toEqual({ deliverAs: "followUp" }); // unknown intent degrades to the old contract
  await executor(false).execute(frame({ payload: { text: "hi", deliver_as: "steer" } }));
  expect(sent[3].opts).toBeUndefined(); // idle: nothing to steer
});

// regression: bug82 - a web set_thinking executed, reported completed, and the
// hub still showed the old level: pi's setter is silent, so the extension is
// the only one who can announce the change. Execution must re-present meta.
test("set_thinking re-announces the level through session meta", async () => {
  const set: string[] = [];
  const meta: Array<Record<string, unknown>> = [];
  const ex = new CommandExecutor({
    pi: { setThinkingLevel: (l: string) => set.push(l) } as never,
    lifecycle: {
      getCurrentCtx: () => null,
      markRemotePrompt: () => {},
      isBusy: () => false,
      runtimeId: "rt_1",
      setSessionMeta: (m: Record<string, unknown>) => meta.push(m),
    } as never,
    sendStatus: () => {},
  });
  await ex.execute(frame({ command: "set_thinking", payload: { level: "medium" } }));
  expect(set).toEqual(["medium"]);
  expect(meta).toEqual([{ thinking_level: "medium" }]);
});
