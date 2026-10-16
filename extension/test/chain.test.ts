import { expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ChainIndex, mapEntry } from "../src/chain.ts";
import { Lifecycle } from "../src/lifecycle.ts";
import { StatusStore } from "../src/status.ts";
import type { WebSocketLike } from "../src/connection.ts";
import type { ExtensionAPIT, ExtensionContextT, SessionEntryT } from "../src/pi-shim.js";

// ---------------------------------------------------------------------------
// fake branch fixtures (plain session entries, pi shape)
// ---------------------------------------------------------------------------

function msg(id: string, parentId: string | null, role: string, text: string, extra: Record<string, unknown> = {}): SessionEntryT {
  return {
    type: "message",
    id,
    parentId,
    timestamp: "2026-10-16T10:00:00.000Z",
    message: { role, content: text, ...extra },
  } as unknown as SessionEntryT;
}

function toolResult(id: string, parentId: string | null, callId: string, out: string): SessionEntryT {
  return {
    type: "message",
    id,
    parentId,
    timestamp: "2026-10-16T10:00:01.000Z",
    message: { role: "toolResult", toolCallId: callId, toolName: "read", content: out, isError: false },
  } as unknown as SessionEntryT;
}

const BRANCH: SessionEntryT[] = [
  { type: "model_change", id: "m1", parentId: null, timestamp: "2026-10-16T09:59:00.000Z", modelId: "x" } as unknown as SessionEntryT,
  msg("a", "m1", "user", "hello"),
  msg("b", "a", "assistant", "hi there"),
  toolResult("c", "b", "tc1", "output"),
  { type: "thinking_level_change", id: "t1", parentId: "c", timestamp: "2026-10-16T10:00:02.000Z", level: "high" } as unknown as SessionEntryT,
  { type: "compaction", id: "d", parentId: "t1", timestamp: "2026-10-16T10:00:03.000Z", summary: "summary", firstKeptEntryId: "a", tokensBefore: 10 } as unknown as SessionEntryT,
  msg("e", "d", "user", "again"),
];

test("chain index maps content entries and reparents over bookkeeping", () => {
  const idx = ChainIndex.fromBranch(BRANCH);
  expect(idx.tip).toBe("e");
  expect(idx.count).toBe(5);
  expect(idx.order.map((o) => o.entry_id)).toEqual(["a", "b", "c", "d", "e"]);
  expect(idx.order.map((o) => o.parent_id)).toEqual([null, "a", "b", "c", "d"]);
  expect(idx.order.map((o) => o.kind)).toEqual(["message.end", "message.end", "tool.end", "session.compact", "message.end"]);
  const tool = idx.order[2];
  expect(tool.payload.tool_call_id).toBe("tc1");
  expect(tool.payload.output).toBe("output");
});

test("rangeAfter / haveWalk negotiate like git", () => {
  const idx = ChainIndex.fromBranch(BRANCH);
  expect(idx.rangeAfter("c")!.map((e) => e.entry_id)).toEqual(["d", "e"]);
  expect(idx.rangeAfter(null)!.length).toBe(5);
  expect(idx.rangeAfter("zz")).toBeNull();
  expect(idx.haveWalk(2)).toEqual(["e", "d"]);
  expect(idx.haveWalk(99).length).toBe(5);
  expect(mapEntry(BRANCH[0])).toBeNull(); // model_change is not chain content
});

test("chunking keeps every entry, in order, within budget", () => {
  const idx = ChainIndex.fromBranch(BRANCH);
  const all = idx.rangeAfter(null)!;
  const chunks = ChainIndex.chunk(all, 600, 2);
  const flat = chunks.flat();
  expect(flat.map((e) => e.entry_id)).toEqual(["a", "b", "c", "d", "e"]);
  for (const c of chunks) expect(c.length).toBeLessThanOrEqual(2);
});

// ---------------------------------------------------------------------------
// lifecycle negotiation over a real worker with a fake socket
// ---------------------------------------------------------------------------

class FakeSocket implements WebSocketLike {
  sent: string[] = [];
  private listeners: Record<string, Array<(ev: unknown) => void>> = {};
  addEventListener(type: string, listener: (ev: unknown) => void): void {
    (this.listeners[type] ??= []).push(listener);
  }
  send(data: string): void {
    this.sent.push(data);
  }
  close(): void {
    for (const l of this.listeners["close"] ?? []) l({ code: 1006 });
  }
  fireOpen(): void {
    for (const l of this.listeners["open"] ?? []) l({});
  }
  fireMessage(obj: unknown): void {
    for (const l of this.listeners["message"] ?? []) l({ data: JSON.stringify(obj) });
  }
}

function frames(sockets: FakeSocket[]): Array<Record<string, unknown>> {
  return sockets.flatMap((s) => s.sent.map((t) => JSON.parse(t) as Record<string, unknown>));
}

async function bootLifecycle(branch: SessionEntryT[]): Promise<{ lc: Lifecycle; sockets: FakeSocket[]; settle: () => Promise<void> }> {
  const dir = mkdtempSync(join(tmpdir(), "pihub-chain-rt-"));
  writeFileSync(join(dir, "config.json"), JSON.stringify({ endpoint: "http://127.0.0.1:1", allow_insecure: true }));
  writeFileSync(join(dir, "credentials.json"), JSON.stringify({ token: "phub_test" }));
  process.env.PI_HUB_DIR = dir;

  const sockets: FakeSocket[] = [];
  const lc = new Lifecycle({
    status: new StatusStore(0),
    piVersion: "1.0.0",
    wsFactory: () => {
      const s = new FakeSocket();
      sockets.push(s);
      return s;
    },
  });
  const pi = {
    on: () => () => {},
    registerCommand: () => {},
    sendUserMessage: () => {},
    getThinkingLevel: () => "medium",
    setThinkingLevel: () => {},
    getSessionName: () => undefined,
    events: {},
  } as unknown as ExtensionAPIT;
  const ctx = {
    ui: { setStatus: () => {}, notify: () => {}, input: async () => undefined, editor: async () => undefined, confirm: async () => true },
    cwd: "/tmp",
    sessionManager: {
      getCwd: () => "/tmp",
      getSessionId: () => "sess_chain",
      getSessionFile: () => "/tmp/s.jsonl",
      getSessionName: () => undefined,
      getBranch: () => branch,
    },
    model: undefined,
  } as unknown as ExtensionContextT;
  lc.onSessionStart(pi, ctx);
  const settle = async () => {
    for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0));
  };
  await settle();
  lc.reconnect(pi); // starts the worker (config now present)
  await settle();
  return { lc, sockets, settle };
}

function liveSocket(sockets: FakeSocket[]): FakeSocket {
  return sockets[sockets.length - 1]; // reconnect replaces the socket
}

test("hello advertises the chain ref for the live session", async () => {
  const { sockets } = await bootLifecycle(BRANCH);
  expect(sockets.length).toBeGreaterThan(0);
  const s = liveSocket(sockets);
  s.fireOpen();
  s.fireMessage({
    v: 1, type: "hello.ok", runtime_id: "rt", epoch: 1, last_seq: 0, needs_snapshot: false,
    heartbeat_interval_ms: 60000, max_frame_bytes: 262144, protocol: 1,
  });
  const hello = frames(sockets).find((f) => f.type === "hello");
  expect(hello).toBeDefined();
  expect(hello!.chain).toEqual([{ native_id: "sess_chain", tip: "e", count: 5 }]);
});

test("check with unknown tip negotiates via have-walk then fast-forwards", async () => {
  const { lc, sockets } = await bootLifecycle(BRANCH);
  const s = liveSocket(sockets);
  s.fireOpen();
  s.fireMessage({
    v: 1, type: "hello.ok", runtime_id: lc.runtimeId, epoch: 1, last_seq: 0, needs_snapshot: false,
    heartbeat_interval_ms: 60000, max_frame_bytes: 262144, protocol: 1,
  });
  // Server holds a tip from an older generation of this chain: unknown id.
  s.fireMessage({ v: 1, type: "chain.check", native_id: "sess_chain", server_tip: "z9" });
  let fs = frames(sockets);
  const have = fs.find((f) => f.type === "chain.have");
  expect(have).toBeDefined();
  expect((have!.ids as string[])[0]).toBe("e"); // tip-first walk
  // Server names the deepest shared entry.
  s.fireMessage({ v: 1, type: "chain.check", native_id: "sess_chain", server_tip: "c" });
  fs = frames(sockets);
  const push = fs.find((f) => f.type === "chain.push");
  expect(push).toBeDefined();
  expect(push!.base).toBe("c");
  expect((push!.entries as Array<Record<string, unknown>>).map((e) => e.entry_id)).toEqual(["d", "e"]);
  // Ack completes the exchange.
  s.fireMessage({ v: 1, type: "chain.ack", native_id: "sess_chain", tip: "e" });
  const summary = lc.chainSummary() as Record<string, unknown>;
  expect(summary.server_tip).toBe("e");
  expect(summary.queued_chunks).toBe(0);
});

test("full push from null base chunks and advances per ack", async () => {
  const { lc, sockets } = await bootLifecycle(BRANCH);
  const s = liveSocket(sockets);
  s.fireOpen();
  s.fireMessage({
    v: 1, type: "hello.ok", runtime_id: lc.runtimeId, epoch: 1, last_seq: 0, needs_snapshot: false,
    heartbeat_interval_ms: 60000, max_frame_bytes: 1400, protocol: 1, // tiny budget -> many chunks
  });
  s.fireMessage({ v: 1, type: "chain.check", native_id: "sess_chain", server_tip: null });
  let fs = frames(sockets).filter((f) => f.type === "chain.push");
  expect(fs.length).toBe(1); // only the first chunk goes out; acks drive the rest
  let expectBase: string | null = null;
  let seen = 0;
  for (let round = 0; round < 10 && fs.length > seen; round++) {
    const chunk = frames(sockets).filter((f) => f.type === "chain.push")[seen] as { base: string | null; entries: Array<{ entry_id: string }> };
    expect(chunk.base).toBe(expectBase);
    expectBase = chunk.entries[chunk.entries.length - 1].entry_id;
    seen++;
    s.fireMessage({ v: 1, type: "chain.ack", native_id: "sess_chain", tip: expectBase });
    fs = frames(sockets).filter((f) => f.type === "chain.push");
  }
  expect(expectBase).toBe("e"); // whole branch moved, tip-first acked
  expect(frames(sockets).filter((f) => f.type === "chain.push").length).toBe(seen); // no extra pushes
});

test("reject renegotiates from the reported server tip, capped", async () => {
  const { lc, sockets } = await bootLifecycle(BRANCH);
  const s = liveSocket(sockets);
  s.fireOpen();
  s.fireMessage({
    v: 1, type: "hello.ok", runtime_id: lc.runtimeId, epoch: 1, last_seq: 0, needs_snapshot: false,
    heartbeat_interval_ms: 60000, max_frame_bytes: 262144, protocol: 1,
  });
  s.fireMessage({ v: 1, type: "chain.check", native_id: "sess_chain", server_tip: "a" });
  // Zombie case: server ref is AHEAD of what we believed possible.
  s.fireMessage({ v: 1, type: "chain.reject", native_id: "sess_chain", server_tip: "e", reason: "not_fast_forward" });
  // e IS in our chain: client re-pushes (e, tip] = empty -> no further pushes.
  const pushesAfter = frames(sockets).filter((f) => f.type === "chain.push" && (f.base as string) === "e");
  expect(pushesAfter.length).toBe(0);
  expect((lc.chainSummary() as Record<string, unknown>).server_tip).toBe("e");
});

test("presence carries a monotonic stamp", () => {
  const lc = new Lifecycle({ status: new StatusStore(0), piVersion: "1.0.0", now: () => 1000 });
  lc.setBusy(true);
  lc.setBusy(false);
  // Presence is latest-wins in the outbox: the surviving record must carry
  // the LAST stamp, which is monotonic past a fixed clock (1000 -> 1001).
  const states = lc.outbox.snapshot().events.filter((e) => e.kind === "agent.state");
  expect(states.length).toBe(1);
  expect(Number(states[0].payload.stamp)).toBe(1001);
});

test("tool.end carries the tool call arguments from its assistant entry", () => {
  const branch: SessionEntryT[] = [
    msg("x", null, "user", "run it"),
    {
      type: "message",
      id: "y",
      parentId: "x",
      timestamp: "2026-10-16T10:00:00.000Z",
      message: {
        role: "assistant",
        content: [
          { type: "text", text: "running" },
          { type: "toolCall", id: "tc9", name: "bash", arguments: { command: "echo hi" } },
        ],
      },
    } as unknown as SessionEntryT,
    {
      type: "message",
      id: "z",
      parentId: "y",
      timestamp: "2026-10-16T10:00:01.000Z",
      message: { role: "toolResult", toolCallId: "tc9", toolName: "bash", content: "hi", isError: false },
    } as unknown as SessionEntryT,
  ];
  const all = ChainIndex.fromBranch(branch).rangeAfter(null) ?? [];
  const tool = all.find((e) => e.kind === "tool.end");
  expect(tool).toBeDefined();
  expect(String(tool!.payload.args)).toContain("echo hi");
});
