import { expect, test } from "bun:test";
import { applyEvent, buildTranscript, liveAfter } from "../src/lib/transcript";
import { presentTool } from "../src/lib/toolformat";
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

/* regression: bug79 - doubling of streamed rows after chain reinit.
 * regression: bug81 - a row that STREAMED IN DURING the fetch may legally be
 * missing from the snapshot (ids are assigned at INSERT; commit order is not
 * id order), so a range trim over the window max deletes a live, committed
 * message: prod lost one of two steers. A live row dies only when either the
 * snapshot contains it, or it was already live BEFORE the fetch started (so
 * the snapshot could have seen it and did not - it is gone). */
test("refetch dedups streamed copies by snapshot membership and floor, raced rows stay", () => {
  const streamed = [row(10, "message.end", { message_id: "m1", role: "assistant", text: "hi" }),
                    row(12, "message.end", { message_id: "m2", role: "assistant", text: "again" })];
  // exact-id copies die; the floor (window min) catches superseded content
  expect(liveAfter(streamed, { ids: new Set([10, 21]), min: 10 }).map((e) => e.id)).toEqual([12]);
  expect(liveAfter(streamed, { ids: new Set([20, 21, 22]), min: 20 }).length).toBe(0);
  expect(liveAfter(streamed, { ids: new Set(), min: null }).map((e) => e.id)).toEqual([10, 12]);
  // bug81 race: live id 20 streamed mid-fetch, snapshot skipped it because
  // id 21 committed first - the old range rule (id <= max) deleted this row
  const racing = [row(20, "message.end", { message_id: "m2", role: "user", text: "steer two" }),
                  row(25, "message.start", { message_id: "m3", role: "assistant" })];
  expect(liveAfter(racing, { ids: new Set([19, 21, 22]), min: 19 }).map((e) => e.id)).toEqual([20, 25]);
  // the synthetic queue replay row once carried i64::MAX, arming the range
  // rule against every live row; membership + a real floor ignore the poison
  const poison = [...streamed, row(2, "message.end", { message_id: "m3", role: "user", text: "y" })];
  expect(liveAfter(poison, { ids: new Set([Number.MAX_SAFE_INTEGER, 1]), min: 1 }).map((e) => e.id)).toEqual([10, 12, 2]);
});

/* regression: bug83 - "$ ?" tool cards. pi fires tool_execution_update before
 * tool_execution_start for most tools (517 of 755 hub tool calls), so the
 * update built the item and the reducer threw the later start frame - the live
 * path's only carrier of args - away as a "duplicate start". */
test("bug83_update_before_start_keeps_args", () => {
  const t = buildTranscript([
    row(1, "tool.update", { tool_call_id: "tc1", name: "bash", text: "running" }),
    row(2, "tool.start", { tool_call_id: "tc1", name: "bash", args: '{"command":"ls -l"}' }),
    row(3, "tool.end", { tool_call_id: "tc1", name: "bash", output: "file1" }),
  ]);
  expect(t.items.length).toBe(1); // merged, not duplicated
  const tool = t.items[0];
  expect(tool.args).toBe('{"command":"ls -l"}');
  expect(tool.updates).toEqual(["running"]); // streamed progress survives
  expect(tool.toolDone).toBe(true);
  expect(presentTool(tool.name ?? "", tool.args ?? "", tool.output ?? "").title).toBe("$ ls -l");
});

test("bug83_late_start_never_overwrites_and_placeholder_name_is_adopted", () => {
  // args already held (chain row first): a late start must not clobber them
  let t = buildTranscript([
    row(1, "tool.end", { chain: true, tool_call_id: "tc1", name: "bash", args: '{"command":"real"}', output: "x" }),
    row(2, "tool.start", { tool_call_id: "tc1", name: "bash", args: '{"command":"late"}' }),
  ]);
  expect(t.items[0].args).toBe('{"command":"real"}');
  // an update row that never carried a name leaves the "tool" placeholder,
  // which the start frame is allowed to replace
  t = buildTranscript([
    row(3, "tool.update", { tool_call_id: "tc2", text: "running" }),
    row(4, "tool.start", { tool_call_id: "tc2", name: "read", args: '{"path":"a.ts"}' }),
  ]);
  expect(t.items[0].name).toBe("read");
  expect(t.items[0].args).toBe('{"path":"a.ts"}');
});

test("bug83_cold_snapshot_tool_rows_keep_their_args", () => {
  const t = buildTranscript([
    row(1, "history.snapshot", {
      messages: [
        { role: "assistant", text: "checking" },
        { role: "tool", tool_call_id: "t1", name: "bash", text: "out", args_summary: '{"command":"pwd"}' },
      ],
    }),
  ]);
  const tool = t.items.find((i) => i.kind === "tool")!;
  expect(tool.args).toBe('{"command":"pwd"}');
  expect(presentTool(tool.name ?? "", tool.args ?? "", tool.output ?? "").title).toBe("$ pwd");
});

test("bug83_no_args_degrades_to_a_named_card_not_a_bare_question_mark", () => {
  const pres = presentTool("bash", "", "some output");
  expect(pres.title).toContain("bash");
  expect(pres.title).not.toContain("?");
  expect(pres.cmd).toBeUndefined();
});
