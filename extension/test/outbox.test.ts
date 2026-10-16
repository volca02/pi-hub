import { describe, expect, test } from "bun:test";
import { Outbox } from "../src/outbox.ts";

function big(n: number): string {
  return "x".repeat(n);
}

describe("outbox coalescing", () => {
  test("message.delta coalesces per (message_id, block) with \\n joins", () => {
    const o = new Outbox();
    o.tryEnqueue("message.delta", { message_id: "m1", block: "text", text: "a" });
    o.tryEnqueue("message.delta", { message_id: "m1", block: "thinking", text: "t" });
    o.tryEnqueue("message.delta", { message_id: "m1", block: "text", text: "b" });
    o.tryEnqueue("message.delta", { message_id: "m2", block: "text", text: "c" });
    const snap = o.snapshot();
    expect(snap.records).toBe(3);
    const m1text = snap.events.find(
      (e) => e.kind === "message.delta" && (e.payload as { message_id: string }).message_id === "m1" && (e.payload as { block: string }).block === "text",
    );
    expect((m1text!.payload as { text: string }).text).toBe("a\nb");
    expect(o.coalesced).toBe(1);
  });
});

describe("outbox presence", () => {
  test("presence is latest-wins replaced", () => {
    const o = new Outbox();
    o.tryEnqueue("agent.state", { busy: false });
    o.tryEnqueue("agent.state", { busy: true });
    o.tryEnqueue("agent.state", { busy: false });
    const snap = o.snapshot();
    expect(snap.records).toBe(1);
    expect((snap.events[0]!.payload as { busy: boolean }).busy).toBe(false);
    expect(o.droppedPresence).toBe(2);
  });
});

describe("outbox drop order", () => {
  test("intermediate dropped before presence, canonical never dropped", () => {
    const o = new Outbox({ maxRecords: 4 });
    o.tryEnqueue("message.end", { message_id: "c1", role: "assistant", text: "1" });
    o.tryEnqueue("message.delta", { message_id: "m", block: "text", text: "d1" });
    o.tryEnqueue("message.delta", { message_id: "m2", block: "text", text: "d2" });
    o.tryEnqueue("agent.state", { busy: true });
    // buffer full now (4 records). Enqueue one more intermediate: forces a drop.
    o.tryEnqueue("message.delta", { message_id: "m3", block: "text", text: "d3" });
    const snap = o.snapshot();
    expect(snap.records).toBe(4);
    expect(snap.events.some((e) => e.kind === "message.end")).toBe(true); // canonical kept
    expect(o.droppedIntermediate).toBe(1);
    expect(o.resyncRequired).toBe(false); // no canonical pressure
  });

  test("presence dropped after intermediates when only transient+canonical remain", () => {
    const o = new Outbox({ maxRecords: 3 });
    o.tryEnqueue("message.end", { message_id: "c1", role: "user", text: "1" });
    o.tryEnqueue("agent.state", { busy: true });
    o.tryEnqueue("message.end", { message_id: "c2", role: "user", text: "2" });
    // full; adding another presence: presence latest-wins removes old presence first
    o.tryEnqueue("agent.state", { busy: false });
    expect(o.snapshot().records).toBe(3);
    const kinds = o.snapshot().events.map((e) => e.kind);
    expect(kinds.filter((k) => k === "message.end")).toHaveLength(2);
  });

  test("canonical pressure sets resync_required and never drops canonical", () => {
    const o = new Outbox({ maxRecords: 2 });
    o.tryEnqueue("message.end", { message_id: "c1", role: "user", text: "1" });
    o.tryEnqueue("message.end", { message_id: "c2", role: "assistant", text: "2" });
    // third canonical cannot fit: none dropped, resync flag set
    o.tryEnqueue("message.end", { message_id: "c3", role: "user", text: "3" });
    expect(o.resyncRequired).toBe(true);
    expect(o.resyncCount).toBeGreaterThan(0);
    const kinds = o.snapshot().events.filter((e) => e.class === "canonical").length;
    expect(kinds).toBeLessThanOrEqual(2);
    // the two originally buffered canonicals were preserved
    const ids = o
      .snapshot()
      .events.map((e) => (e.payload as { message_id?: string }).message_id)
      .filter(Boolean);
    expect(ids).toContain("c1");
    expect(ids).toContain("c2");
    expect(o.droppedIntermediate).toBe(0);
  });

  test("byte limit drops intermediates first", () => {
    const o = new Outbox({ maxRecords: 1000, maxBytes: 2000 });
    o.tryEnqueue("message.end", { message_id: "c1", role: "user", text: big(200) });
    for (let i = 0; i < 20; i++) {
      o.tryEnqueue("message.delta", { message_id: `m${i}`, block: "text", text: big(300) });
    }
    expect(o.byteSize).toBeLessThanOrEqual(2000);
    expect(o.droppedIntermediate).toBeGreaterThan(0);
    expect(o.resyncRequired).toBe(false);
    expect(o.snapshot().events.some((e) => e.kind === "message.end")).toBe(true);
  });

  test("markResyncHandled clears the flag", () => {
    const o = new Outbox({ maxRecords: 1 });
    o.tryEnqueue("message.end", { message_id: "c1", role: "user", text: "1" });
    o.tryEnqueue("message.end", { message_id: "c2", role: "user", text: "2" });
    expect(o.resyncRequired).toBe(true);
    o.markResyncHandled();
    expect(o.resyncRequired).toBe(false);
  });
});

describe("outbox drain / ack trimming support", () => {
  test("drain preserves order and moves records to the buffer", () => {
    const o = new Outbox();
    o.tryEnqueue("message.end", { message_id: "c1", role: "user", text: "1" });
    o.tryEnqueue("message.delta", { message_id: "m", block: "text", text: "d" });
    o.tryEnqueue("message.end", { message_id: "c2", role: "assistant", text: "2" });
    const buffer = [] as import("../src/outbox.ts").OutboxRecord[];
    const n = o.drain(buffer, 10, 1024 * 1024);
    expect(n).toBe(3);
    expect(o.size).toBe(0);
    expect(buffer.map((r) => r.ev.kind)).toEqual(["message.end", "message.delta", "message.end"]);
    expect(buffer[0]!.ev.payload.message_id).toBe("c1");
  });

  test("drain respects record/byte caps", () => {
    const o = new Outbox();
    for (let i = 0; i < 10; i++) o.tryEnqueue("message.end", { message_id: `c${i}`, role: "user", text: "x" });
    const buffer = [] as import("../src/outbox.ts").OutboxRecord[];
    const n = o.drain(buffer, 3, 1024 * 1024);
    expect(n).toBe(3);
    expect(o.size).toBe(7);
  });
});
