import { expect, test } from "bun:test";
import { applyEvent, buildTranscript } from "../src/lib/transcript";
import type { EventRow } from "../src/types";

const row = (id: number, kind: string, payload: unknown): EventRow =>
  ({ id, session_id: "s", sequence: id, kind, class: "canonical", payload, created_at: "t" }) as EventRow;

test("batched settle merges in place: order preserved, chain data wins", () => {
  const replaces = ["m1", "tc1"];
  const batch = [
    { ...row(7, "message.end", { chain: true, message_id: "m1", role: "assistant", text: "let me check done", thinking: "hmm", replaces }), id: 7 },
    { ...row(8, "tool.end", { chain: true, tool_call_id: "tc1", name: "bash", args: "ls", output: "file1", replaces }), id: 8 },
  ];
  const t = buildTranscript([
    row(1, "message.start", { message_id: "m1", role: "assistant" }),
    row(2, "message.delta", { message_id: "m1", text: "let me check" }),
    row(3, "tool.start", { tool_call_id: "tc1", name: "bash", args: "ls" }),
    row(4, "tool.update", { tool_call_id: "tc1", text: "running" }),
    row(5, "tool.end", { tool_call_id: "tc1", name: "bash", output: "file1" }),
    row(6, "message.delta", { message_id: "m1", text: " done" }),
    { ...row(9, "message.end", { chain: true, message_id: "m1", role: "assistant", text: "let me check done", thinking: "hmm", replaces }), batch },
  ]);
  // merged, not recreated: same order as streamed, thinking from the chain row
  expect(t.items.map((i) => i.kind).join(",")).toBe("message,tool");
  const [msg, tool] = t.items;
  expect(msg.blocks?.some((b) => b.type === "thinking" && b.text === "hmm")).toBe(true);
  expect(tool.args).toBe("ls");
  expect(tool.updates?.length).toBe(1); // streamed progress survives the merge
});

test("solo chain rows never delete items another chain row built", () => {
  const replaces = ["m1", "tc1"];
  const t = buildTranscript([
    row(1, "message.start", { message_id: "m1", role: "assistant" }),
    row(2, "tool.start", { tool_call_id: "tc1", name: "bash", args: "ls" }),
    // legacy solo fanout: every row carries the full replaces list
    row(3, "message.end", { chain: true, message_id: "m1", role: "assistant", text: "hi", replaces }),
    row(4, "tool.end", { chain: true, tool_call_id: "tc1", name: "bash", args: "ls", output: "x", replaces }),
  ]);
  expect(t.items.map((i) => i.kind).join(",")).toBe("message,tool");
});

/* regression: bug40 bug43 bug44 - reloaded tab must still show tool calls that live view streamed */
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

/* regression: bug79 - doubling of streamed rows after chain reinit */
test("refetch trims streamed copies: live items at/below the window ceiling die, newer stay", () => {
  const streamed = [row(10, "message.end", { message_id: "m1", role: "assistant", text: "hi" }),
                    row(12, "message.end", { message_id: "m2", role: "assistant", text: "again" })];
  // window refetched after a chain reinit: same content persisted as fresh
  // ids up to 20 -> both streamed rows are stale copies
  expect(liveAfter(streamed, 20).length).toBe(0);
  // nothing persisted yet (empty window): keep everything
  expect(liveAfter(streamed, null)).toEqual(streamed);
  // a frame arrived mid-refetch beyond the ceiling: it stays live
  const newer = [...streamed, row(25, "message.start", { message_id: "m3", role: "assistant" })];
  expect(liveAfter(newer, 20).map((e) => e.id)).toEqual([25]);
});
