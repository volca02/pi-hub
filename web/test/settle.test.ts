import { expect, test } from "bun:test";
import { applyEvent, buildTranscript } from "../src/lib/transcript";
import type { EventRow } from "../src/types";

const row = (id: number, kind: string, payload: unknown): EventRow =>
  ({ id, session_id: "s", sequence: id, kind, class: "canonical", payload, created_at: "t" }) as EventRow;

test("chain settle merge keeps tool items with args and updates", () => {
  const t = buildTranscript([
    row(1, "message.start", { message_id: "m1", role: "assistant" }),
    row(2, "tool.start", { tool_call_id: "tc1", name: "bash", args: "ls" }),
    row(3, "tool.update", { tool_call_id: "tc1", text: "running" }),
    row(4, "tool.end", { tool_call_id: "tc1", name: "bash", output: "file1" }),
    row(5, "message.delta", { message_id: "m1", text: "done" }),
    // settle: chain rows land, superseding the live message/tool scratch rows
    row(6, "tool.end", { chain: true, tool_call_id: "tc1", name: "bash", output: "file1", args: "ls", replaces: ["tc1", "m1"] }),
    row(7, "message.end", { chain: true, message_id: "m1", role: "assistant", text: "done", replaces: ["m1"] }),
    row(8, "agent.state", { busy: false }),
    row(9, "agent.queue", { digest: null, steering: [], follow_up: [], api: 1 }),
  ]);
  const tools = t.items.filter((i) => i.kind === "tool");
  expect(tools.length).toBe(1);
  expect(tools[0].output).toBe("file1");
  expect(tools[0].args).toBe("ls");
  expect(tools[0].updates.length).toBe(1);
  const msgs = t.items.filter((i) => i.kind === "message");
  expect(msgs.length).toBe(1);
});

test("reinit window (chain tool.end alone) still renders tools", () => {
  const t = buildTranscript([
    row(10, "message.end", { chain: true, message_id: "m1", role: "user", text: "hi" }),
    row(11, "tool.end", { chain: true, tool_call_id: "tc1", name: "read", args: "f", output: "data" }),
    row(12, "message.end", { chain: true, message_id: "m2", role: "assistant", text: "ok" }),
  ]);
  expect(t.items.filter((i) => i.kind === "tool").length).toBe(1);
});

test("history.snapshot does not wipe existing conversation", () => {
  let t = buildTranscript([
    row(1, "message.end", { message_id: "m1", role: "user", text: "hello" }),
    row(2, "tool.end", { tool_call_id: "tc1", name: "bash", output: "x" }),
    row(3, "tool.end", { tool_call_id: "tc2", name: "read", output: "y" }),
  ]);
  expect(t.items.filter((i) => i.kind === "tool").length).toBe(2);
  // a late snapshot arriving on the live socket must not blank the tools
  t = applyEvent(t, row(4, "history.snapshot", { messages: [{ role: "user", text: "hello" }] }));
  expect(t.items.filter((i) => i.kind === "tool").length).toBe(2);
});

test("agent.queue stamps never displace tool items", () => {
  let t = buildTranscript([
    row(1, "tool.end", { tool_call_id: "tc1", name: "bash", output: "x" }),
    row(2, "agent.queue", { digest: "abc", steering: ["next thing"], follow_up: [], api: 1 }),
  ]);
  expect(t.items.filter((i) => i.kind === "tool").length).toBe(1);
  expect(t.items[t.items.length - 1].kind).toBe("agent.queue");
  // drained queue: chip disappears, tool stays
  t = applyEvent(t, row(3, "agent.queue", { digest: null, steering: [], follow_up: [], api: 1 }));
  expect(t.items.filter((i) => i.kind === "tool").length).toBe(1);
  expect(t.items.filter((i) => i.kind === "agent.queue").length).toBe(0);
});

test("legacy user.queued chips: render, consume on echo, suppressed by agent.queue", () => {
  let t = buildTranscript([
    row(1, "user.queued", { text: "do the next thing", mode: "followUp", api: 1 }),
    row(2, "agent.state", { busy: true }),
  ]);
  expect(t.items.filter((i) => i.kind === "user.queued").length).toBe(1);
  expect(t.items[t.items.length - 1].kind).toBe("user.queued"); // pinned bottom
  // consumed when pi's user echo lands (prefix match, whitespace-insensitive)
  t = applyEvent(t, row(3, "message.end", { message_id: "u1", role: "user", text: "do  the\nnext thing" }));
  expect(t.items.filter((i) => i.kind === "user.queued").length).toBe(0);
  // rows without api:1 are ignored
  t = applyEvent(t, row(4, "user.queued", { text: "legacy junk", mode: "steer" }));
  expect(t.items.filter((i) => i.kind === "user.queued").length).toBe(0);
  // once a real agent.queue stamp exists, legacy rows are noise
  let t2 = buildTranscript([
    row(5, "agent.queue", { digest: "abc", steering: ["x"], follow_up: [], api: 1 }),
    row(6, "user.queued", { text: "late legacy", mode: "steer", api: 1 }),
  ]);
  expect(t2.items.filter((i) => i.kind === "user.queued").length).toBe(0);
});
