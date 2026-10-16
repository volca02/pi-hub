import { expect, test } from "bun:test";
import { LiveMessageIds } from "../src/events.ts";

// Regression: ids derived from streaming content re-changed on every delta
// and the web view fragmented one message into many bubbles.

test("live message id stays stable across start, deltas and end", () => {
  const ids = new LiveMessageIds("t");
  const msg = { role: "assistant", content: [] as unknown[] };
  const start = ids.begin(msg, "assistant");
  msg.content.push({ type: "text", text: "The picture" });
  expect(ids.current(msg, "assistant")).toBe(start);
  msg.content.push({ type: "text", text: " is complete - I found" });
  expect(ids.current(msg, "assistant")).toBe(start);
  expect(ids.end(msg, "assistant")).toBe(start);
});

test("consecutive messages get different ids; ids never alias across runs", () => {
  const a = new LiveMessageIds("a");
  const b = new LiveMessageIds("b"); // stands for a new pi process
  const m1 = { role: "assistant" };
  const id1 = a.begin(m1, "assistant");
  a.end(m1, "assistant");
  const m2 = { role: "assistant" };
  const id2 = a.begin(m2, "assistant");
  const idOtherRun = b.begin(m1, "assistant"); // same object, other salt
  expect(id1).not.toBe(id2);
  expect(id1).not.toBe(idOtherRun);
});

test("delta for a swapped object adopts the open message of that role", () => {
  const ids = new LiveMessageIds("t");
  const msg = { role: "assistant" };
  const start = ids.begin(msg, "assistant");
  const swapped = { role: "assistant" }; // hypothetical runtime copy
  expect(ids.current(swapped, "assistant")).toBe(start);
});

test("delta without any open message adopts the object (missed start)", () => {
  const ids = new LiveMessageIds("t");
  const msg = { role: "user" };
  const adopted = ids.current(msg, "user");
  expect(adopted.length).toBeGreaterThan(0);
  expect(ids.current(msg, "user")).toBe(adopted);
});

test("after end, the next message of the same role gets a fresh id", () => {
  const ids = new LiveMessageIds("t");
  const m1 = { role: "assistant" };
  const id1 = ids.end(m1, "assistant"); // end without start: adopts, then closes
  const m2 = { role: "assistant" };
  const id2 = ids.begin(m2, "assistant");
  expect(id2).not.toBe(id1);
});
