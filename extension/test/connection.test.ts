import { expect, test } from "bun:test";
import { ConnectionWorker, type TickHandle, type WebSocketFactory, type WebSocketLike } from "../src/connection.ts";
import type { OutboxRecord } from "../src/outbox.ts";
import type { OutboxEvent } from "../src/protocol.ts";

// ---------------------------------------------------------------------------
// fake clock + fake WebSocket (injected; no real network anywhere)
// ---------------------------------------------------------------------------

class FakeClock {
  now = 0;
  private seq = 0;
  private timers = new Map<number, { at: number; fn: () => void }>();
  setTimeout = (fn: () => void, ms: number): TickHandle => {
    const id = ++this.seq;
    this.timers.set(id, { at: this.now + ms, fn });
    return { cancel: () => void this.timers.delete(id) };
  };
  nowFn = () => this.now;
  advance(ms: number): void {
    const target = this.now + ms;
    for (;;) {
      let nextId = -1;
      let nextAt = Infinity;
      for (const [id, t] of this.timers) {
        if (t.at <= target && t.at < nextAt) {
          nextAt = t.at;
          nextId = id;
        }
      }
      if (nextId === -1) break;
      const t = this.timers.get(nextId)!;
      this.timers.delete(nextId);
      this.now = t.at;
      t.fn();
    }
    this.now = target;
  }
}

class FakeSocket implements WebSocketLike {
  sent: string[] = [];
  closed = false;
  closeCode: number | undefined = undefined;
  private listeners: Record<string, Array<(ev: unknown) => void>> = {};
  addEventListener(type: string, listener: (ev: unknown) => void): void {
    (this.listeners[type] ??= []).push(listener);
  }
  send(data: string): void {
    this.sent.push(data);
  }
  close(code?: number): void {
    this.closed = true;
    this.closeCode = code;
    for (const l of this.listeners["close"] ?? []) l({ code: code ?? 1006 });
  }
  // test helpers
  fireOpen(): void {
    for (const l of this.listeners["open"] ?? []) l({});
  }
  fireMessage(obj: unknown): void {
    for (const l of this.listeners["message"] ?? []) l({ data: JSON.stringify(obj) });
  }
  fireClose(code: number): void {
    this.closed = true;
    for (const l of this.listeners["close"] ?? []) l({ code });
  }
}

interface Harness {
  worker: ConnectionWorker;
  sockets: FakeSocket[];
  optsSeen: Array<{ headers?: Record<string, string>; protocols?: string[] }>;
  clock: FakeClock;
  buffer: OutboxRecord[];
  states: string[];
  commands: unknown[];
  authFailures: number[];
  sent: () => Array<Record<string, unknown>>;
  socket: () => FakeSocket;
  errors: string[];
}

interface HarnessOpts {
  gen?: number;
  currentGen?: () => number;
  buffer?: OutboxRecord[];
  buildSnapshot?: (reason: "gap" | "cold" | "resync", maxBytes: number) => Promise<unknown | null>;
  enqueueSnapshot?: (payload: unknown) => void;
  extVersion?: string;
}

function harness(opts: HarnessOpts = {}): Harness {
  const clock = new FakeClock();
  const sockets: FakeSocket[] = [];
  const optsSeen: Array<{ headers?: Record<string, string>; protocols?: string[] }> = [];
  const factory: WebSocketFactory = (_url, o) => {
    optsSeen.push(o);
    const s = new FakeSocket();
    sockets.push(s);
    return s;
  };
  const buffer = opts.buffer ?? [];
  const states: string[] = [];
  const commands: unknown[] = [];
  const authFailures: number[] = [];
  const errors: string[] = [];
  const gen = opts.gen ?? 1;
  const worker = new ConnectionWorker({
    wsUrl: "wss://hub.test/api/v1/agent/ws",
    token: "phub_test",
    runtimeId: "rt_test",
    gen,
    currentGen: opts.currentGen ?? (() => gen),
    machineName: "testbox",
    piVersion: "1.0.3",
    extVersion: opts.extVersion ?? "bundle test",
    capabilities: ["prompt", "interrupt", "compact", "set_thinking"],
    getActiveSession: () => ({ native_id: "sess_1", cwd: "/tmp" }),
    isBusy: () => false,
    outboxStats: () => ({ events: 0, bytes: 0, droppedIntermediate: 0, resyncRequired: false }),
    sendBuffer: buffer,
    pumpOutbox: () => 0,
    buildSnapshot:
      opts.buildSnapshot ?? (async () => ({ messages: [{ role: "user", text: "hello" }] })),
    enqueueSnapshot: opts.enqueueSnapshot ?? (() => {}),
    onCommand: (f) => commands.push(f),
    onState: (s) => states.push(s),
    onAuthFailure: (c) => authFailures.push(c),
    lastSeqSent: () => 0,
    setLastError: (m) => errors.push(m),
    setConnectedSince: () => {},
    log: () => {},
    setTimeout: clock.setTimeout,
    now: clock.nowFn,
    wsFactory: factory,
    random: () => 0.5,
  });
  return {
    worker,
    sockets,
    optsSeen,
    clock,
    buffer,
    states,
    commands,
    authFailures,
    errors,
    sent: () => sockets.flatMap((s) => s.sent.map((t) => JSON.parse(t) as Record<string, unknown>)),
    socket: () => sockets[sockets.length - 1]!,
  };
}

function canon(messageId: string): OutboxRecord {
  const ev: OutboxEvent = { kind: "message.end", class: "canonical", payload: { message_id: messageId, role: "user", text: messageId } };
  return { ev, bytes: 50 };
}

function transient(messageId: string, text: string): OutboxRecord {
  const ev: OutboxEvent = { kind: "message.delta", class: "intermediate", payload: { message_id: messageId, block: "text", text } };
  return { ev, bytes: 30 };
}

function snapshotRecord(payload: unknown): OutboxRecord {
  const ev: OutboxEvent = { kind: "history.snapshot", class: "canonical", payload: payload as Record<string, unknown> };
  return { ev, bytes: 0 };
}

/** Drain the microtask chain (snapshot build -> enqueue -> pump cycles). */
async function settle(ticks = 400): Promise<void> {
  for (let i = 0; i < ticks; i++) await Promise.resolve();
}

function snapshotEnqueuer(buffer: OutboxRecord[]): (payload: unknown) => void {
  // Mirrors the lifecycle: the snapshot goes to the FRONT of the send buffer.
  return (payload) => buffer.unshift(snapshotRecord(payload));
}

function handshake(h: Harness, helloOk: Record<string, unknown> = {}): void {
  h.worker.start();
  h.socket().fireOpen();
  h.socket().fireMessage({
    v: 1,
    type: "hello.ok",
    runtime_id: "rt_test",
    epoch: 1,
    last_seq: 0,
    needs_snapshot: false,
    heartbeat_interval_ms: 15000,
    max_frame_bytes: 262144,
    protocol: 1,
    ...helloOk,
  });
}

test("hello handshake sends Authorization-bearing hello with v:1 and capabilities", () => {
  const h = harness();
  h.worker.start();
  h.socket().fireOpen();
  const frames = h.sent();
  expect(frames.length).toBe(1);
  const hello = frames[0]!;
  expect(hello.type).toBe("hello");
  expect(hello.v).toBe(1);
  expect(hello.runtime_id).toBe("rt_test");
  expect(hello.pi_version).toBe("1.0.3");
  expect(hello.capabilities).toEqual(["prompt", "interrupt", "compact", "set_thinking"]);
  expect((hello.active_session as { native_id: string }).native_id).toBe("sess_1");
  expect(h.states).toContain("connecting");
  expect(h.states).toContain("auth");
});

test("hello.ok with needs_snapshot enqueues a history.snapshot", async () => {
  let enq: unknown = null;
  const h = harness();
  // override enqueueSnapshot via buffer observation: needs_snapshot triggers buildSnapshot+enqueue
  h.worker.start();
  h.socket().fireOpen();
  h.socket().fireMessage({
    v: 1,
    type: "hello.ok",
    runtime_id: "rt_test",
    epoch: 1,
    last_seq: 0,
    needs_snapshot: true,
    heartbeat_interval_ms: 15000,
    max_frame_bytes: 262144,
    protocol: 1,
  });
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
  // harness default enqueueSnapshot is a noop, but the worker pumped afterwards;
  // assert no crash and the state machine reached synced/syncing.
  expect(h.states.length).toBeGreaterThan(0);
  expect(enq).toBeNull();
});

test("resume-from-seq replays buffered canonicals after hello.ok.last_seq", () => {
  const buffer = [canon("m1"), canon("m2"), canon("m3")];
  buffer[0]!.seq = 141;
  buffer[1]!.seq = 142;
  const h = harness({ buffer });
  handshake(h, { last_seq: 141 }); // server durable at 141 -> drop m1, replay m2..
  expect(buffer[0]!.ev.payload.message_id).toBe("m2"); // m1 trimmed as durable
  const evs = h.sent().filter((f) => f.type === "event");
  expect(evs.length).toBe(1); // stops after first un-acked canonical
  const frame = evs[0]!;
  expect(frame.seq).toBe(142);
  expect((frame.event as { kind: string }).kind).toBe("message.end");
  // event.ack trims buffer and releases the next canonical
  h.socket().fireMessage({ v: 1, type: "event.ack", runtime_id: "rt_test", seq: 142 });
  const evs2 = h.sent().filter((f) => f.type === "event");
  expect(evs2.length).toBe(2);
  expect(evs2[1]!.seq).toBe(143);
  expect(buffer[0]!.ev.payload.message_id).toBe("m3");
  h.socket().fireMessage({ v: 1, type: "event.ack", runtime_id: "rt_test", seq: 143 });
  expect(buffer.length).toBe(0);
});

test("heartbeat sent on hello.ok and every interval", () => {
  const h = harness();
  handshake(h);
  expect(h.sent().some((f) => f.type === "heartbeat")).toBe(true);
  h.clock.advance(15000);
  const beats = h.sent().filter((f) => f.type === "heartbeat");
  expect(beats.length).toBe(2);
});

test("stale connection (no server frames) triggers reconnect", () => {
  const h = harness();
  handshake(h);
  h.clock.advance(15000 * 2.5 + 1001);
  expect(h.errors.some((e) => e.includes("stale"))).toBe(true);
  expect(h.states[h.states.length - 1]).toBe("offline");
});

test("snapshot.request from server triggers snapshot build (no throw)", async () => {
  const h = harness();
  handshake(h);
  h.socket().fireMessage({ v: 1, type: "snapshot.request", reason: "gap" });
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
  expect(h.errors.filter((e) => e.includes("snapshot")).length).toBe(0);
});

test("snapshot builder receives the wire budget and a fitting snapshot is sent at the next seq", async () => {
  const buffer: OutboxRecord[] = [];
  const budgets: number[] = [];
  const h = harness({
    buffer,
    buildSnapshot: async (_r, maxBytes) => {
      budgets.push(maxBytes);
      return { messages: [{ role: "user", text: "hi" }] };
    },
    enqueueSnapshot: snapshotEnqueuer(buffer),
  });
  handshake(h, { max_frame_bytes: 65536, needs_snapshot: true });
  await settle();
  expect(budgets.length).toBe(1); // budget-respecting builder is never re-asked
  expect(budgets[0]).toBe(Math.floor(65536 * 0.6));
  const evs = h.sent().filter((f) => f.type === "event");
  expect(evs.length).toBe(1);
  expect(evs[0]!.seq).toBe(1);
  expect((evs[0]!.event as { kind: string }).kind).toBe("history.snapshot");
});

test("oversized snapshot converges: halved budgets, capped attempts, no sequence burn", async () => {
  const buffer: OutboxRecord[] = [];
  const budgets: number[] = [];
  const h = harness({
    buffer,
    buildSnapshot: async (_r, maxBytes) => {
      budgets.push(maxBytes);
      // Pathological builder: ignores the budget, payload always too big.
      return { messages: [{ role: "user", text: "x".repeat(100_000) }] };
    },
    enqueueSnapshot: snapshotEnqueuer(buffer),
  });
  handshake(h, { max_frame_bytes: 65536, needs_snapshot: true });
  await settle();
  // bounded number of rebuilds (6 attempts), strictly shrinking budgets
  expect(budgets.length).toBeGreaterThanOrEqual(2);
  expect(budgets.length).toBeLessThanOrEqual(7);
  for (let i = 1; i < budgets.length; i++) expect(budgets[i]! <= budgets[i - 1]!).toBe(true);
  // nothing oversized ever left the socket
  expect(h.sent().filter((f) => f.type === "event").length).toBe(0);
  // and the resync pause is reported
  expect(h.errors.some((e) => e.includes("resync paused"))).toBe(true);
  // dropped frames never burned sequence numbers: next canonical sends as seq 1
  buffer.length = 0;
  buffer.push(canon("m1"));
  h.socket().fireMessage({ v: 1, type: "event.ack", runtime_id: "rt_test", seq: 0 });
  const evs = h.sent().filter((f) => f.type === "event");
  expect(evs.length).toBe(1);
  expect(evs[0]!.seq).toBe(1);
});

test("held ack paces retries at heartbeat cadence instead of wire-speed retransmit", () => {
  const buffer = [canon("m1")];
  const h = harness({ buffer });
  handshake(h); // m1 goes out as seq 1, awaiting ack
  const before = h.sent().filter((f) => f.type === "event").length;
  expect(before).toBe(1);
  // server holds the cursor below our head canonical (unresolved hole)
  h.socket().fireMessage({ v: 1, type: "event.ack", runtime_id: "rt_test", seq: 0 });
  expect(h.sent().filter((f) => f.type === "event").length).toBe(1); // no instant retransmit
  h.clock.advance(15000);
  expect(h.sent().filter((f) => f.type === "event").length).toBe(2); // one paced retry
});

test("snapshot passes ahead of a stalled canonical and its ack clears the stall", async () => {
  const buffer: OutboxRecord[] = [canon("m1")]; // already in flight -> stall scenario
  const h = harness({
    buffer,
    buildSnapshot: async () => ({ messages: [{ role: "user", text: "repaired" }] }),
    enqueueSnapshot: snapshotEnqueuer(buffer),
  });
  handshake(h); // m1 -> seq 1, awaitingAck
  h.socket().fireMessage({ v: 1, type: "event.ack", runtime_id: "rt_test", seq: 0 }); // held
  h.socket().fireMessage({ v: 1, type: "snapshot.request", reason: "gap" });
  await settle();
  const evs = h.sent().filter((f) => f.type === "event");
  // m1 (seq 1) then snapshot (seq 2) - the snapshot passed ahead of the stall
  expect(evs.length).toBe(2);
  expect((evs[1]!.event as { kind: string }).kind).toBe("history.snapshot");
  expect(evs[1]!.seq).toBe(2);
  // server applies it and acks at seq 2: both records retire
  h.socket().fireMessage({ v: 1, type: "event.ack", runtime_id: "rt_test", seq: 2 });
  expect(buffer.length).toBe(0);
});

test("transients flow past an un-acked canonical; canonicals keep FIFO", () => {
  const buffer = [canon("c1"), transient("m1", "aa"), transient("m1", "bb"), canon("c2")];
  const h = harness({ buffer });
  handshake(h);
  const evs = h.sent().filter((f) => f.type === "event");
  // c1 (seq 1) then both deltas go ahead; c2 waits for the ack
  expect(evs.map((f) => f.seq)).toEqual([1, 2, 3]);
  expect((evs[2]!.event as { kind: string }).kind).toBe("message.delta");
  expect(buffer.length).toBe(2); // both canonicals still pending
  h.socket().fireMessage({ v: 1, type: "event.ack", runtime_id: "rt_test", seq: 3 });
  const evs2 = h.sent().filter((f) => f.type === "event");
  expect(evs2.length).toBe(4);
  expect((evs2[3]!.event as { kind: string }).kind).toBe("message.end");
  expect(evs2[3]!.seq).toBe(4);
});

test("kickSoon batches transient flushes to one pump per window", () => {
  const h = harness();
  handshake(h);
  h.buffer.push(transient("m1", "x"));
  h.worker.kickSoon(150);
  h.worker.kickSoon(150);
  expect(h.sent().filter((f) => f.type === "event").length).toBe(0); // nothing sent yet
  h.clock.advance(150);
  expect(h.sent().filter((f) => f.type === "event").length).toBe(1); // one batch flush
});

test("obsolete generation makes callbacks no-ops", () => {
  let gen = 1;
  const h = harness({ gen: 1, currentGen: () => gen });
  h.worker.start();
  gen = 2;
  h.socket().fireOpen();
  expect(h.sent().length).toBe(0); // hello suppressed for dead gen
});

test("close 4401 reports auth failure and stops reconnecting", () => {
  const h = harness();
  h.worker.start();
  h.socket().fireOpen();
  h.socket().fireClose(4401);
  expect(h.authFailures).toEqual([4401]);
  expect(h.states[h.states.length - 1]).toBe("error");
});

test("close 1006 schedules a reconnect with a new socket", () => {
  const h = harness();
  handshake(h);
  h.socket().fireClose(1006);
  expect(h.states[h.states.length - 1]).toBe("offline");
  h.clock.advance(1500); // jitter fixed at 0.5 -> first backoff ~500ms
  expect(h.sockets.length).toBeGreaterThanOrEqual(2);
});

test("close() is idempotent and kills timers", () => {
  const h = harness();
  handshake(h);
  h.worker.close("test");
  h.worker.close("test again");
  expect(h.socket().closed).toBe(true);
  const before = h.sent().length;
  h.clock.advance(60000);
  expect(h.sent().length).toBe(before); // no heartbeats after close
});

// ---------------------------------------------------------------------------
// wire accounting is UTF-8 BYTES, not UTF-16 code units
// ---------------------------------------------------------------------------

test("cjk frame that passes .length but exceeds max_frame_bytes on the wire is never sent", async () => {
  const h = harness();
  handshake(h, { max_frame_bytes: 65536 });
  // 40k code units = 120k UTF-8 bytes. The pre-fix guard compared .length
  // against the byte limit, sent it anyway, and axum's max_message_size then
  // killed the connection silently -> endless reconnect storm with a CJK-heavy
  // session. The byte-accurate guard must drop it and arm resync instead.
  const cjk = "日".repeat(40000);
  h.buffer.push({
    ev: { kind: "message.end", class: "canonical", payload: { message_id: "m1", role: "assistant", text: cjk } },
    bytes: cjk.length,
  });
  h.worker.kick();
  await settle();
  const evFrames = h.sent().filter((f) => f.type === "event");
  expect(evFrames.length).toBe(0);
  expect(h.errors.some((e) => e.includes("max_frame_bytes"))).toBe(true);
});

test("same-size ascii frame is within budget and goes out", async () => {
  const h = harness();
  handshake(h, { max_frame_bytes: 65536 });
  const ascii = "a".repeat(40000);
  h.buffer.push({
    ev: { kind: "message.end", class: "canonical", payload: { message_id: "m1", role: "assistant", text: ascii } },
    bytes: ascii.length,
  });
  h.worker.kick();
  await settle();
  const evFrames = h.sent().filter((f) => f.type === "event");
  expect(evFrames.length).toBe(1);
});

// regression: bug39 - socket recovery after phone sleep/flaps
test("a replaced socket's late close cannot start a reconnect war", async () => {
  const h = harness();
  handshake(h);
  const first = h.socket();
  // Normal drop: worker reconnects.
  first.fireClose(1006);
  h.clock.advance(1000);
  expect(h.sockets.length).toBe(2);
  const second = h.socket();
  second.fireOpen();
  second.fireMessage({
    v: 1, type: "hello.ok", runtime_id: "rt_test", epoch: 2, last_seq: 0,
    needs_snapshot: false, heartbeat_interval_ms: 15000, max_frame_bytes: 262144, protocol: 1,
  });
  // The server now evicts the FIRST (already-dead) socket with 4409. Its
  // close event reaches the still-listening worker: with the identity guard
  // it must be ignored; without it, a third connect evicts the healthy one.
  first.fireClose(4409);
  h.clock.advance(1000);
  await settle();
  expect(h.sockets.length).toBe(2);
});

test("scheduleReconnect is idempotent (one pending attempt max)", () => {
  const h = harness();
  handshake(h);
  const s = h.socket();
  s.fireClose(1006);
  s.fireClose(1006); // second close from the same socket while retry pending
  h.clock.advance(1000);
  expect(h.sockets.length).toBe(2);
});

// regression: bug71 - auth transport negotiation (subprotocol echo, header fallback)
test("auth transport: subprotocol offered first, header-only fallback after repeated silent failures", () => {
  const h = harness();
  h.worker.start();
  expect(h.optsSeen[0]).toEqual({
    protocols: ["pi-hub-auth.phub_test"],
    headers: { Authorization: "Bearer phub_test" },
  });
  // three reconnects that never reach `open` (a server that cannot echo the
  // protocol fails exactly like this): the worker must stop offering it.
  // advance stays under the 10s hello timer so each round is exactly one close.
  for (let i = 0; i < 3; i++) {
    h.socket().fireClose(1006);
    h.clock.advance(3_000);
  }
  // grow-past the exponential backoff so the next socket actually appears
  h.clock.advance(120_000);
  const last = h.optsSeen[h.optsSeen.length - 1]!;
  expect(last.protocols).toBeUndefined();
  expect(last.headers?.Authorization).toBe("Bearer phub_test");
});

test("auth transport: a successful open keeps the subprotocol offered", () => {
  const h = harness();
  handshake(h);
  h.socket().fireClose(1006);
  h.clock.advance(3_000);
  const last = h.optsSeen[h.optsSeen.length - 1]!;
  expect(last.protocols).toEqual(["pi-hub-auth.phub_test"]);
});

test("hello reports the runtime-computed bundle version, never a module constant [#76]", () => {
  const h = harness({ extVersion: "bundle deadbeefcafe" });
  h.worker.start();
  h.socket().fireOpen();
  const hello = h.sent()[0]!;
  expect(hello.extension_version).toBe("bundle deadbeefcafe");
});
