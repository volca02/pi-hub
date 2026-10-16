import { expect, test } from "bun:test";
import { StatusStore, stateText } from "../src/status.ts";

test("state text matches spec 6.1", () => {
  expect(stateText("not_configured", 0)).toBe("Hub: setup");
  expect(stateText("disabled", 5)).toBe("Hub: off");
  expect(stateText("connecting", 0)).toBe("Hub: connecting");
  expect(stateText("auth", 0)).toBe("Hub: auth");
  expect(stateText("syncing", 42)).toBe("Hub: syncing (42)");
  expect(stateText("synced", 0)).toBe("Hub: synced");
  expect(stateText("offline", 7)).toBe("Hub: offline (7)");
  expect(stateText("error", 0)).toBe("Hub: error");
  expect(stateText("degraded", 3)).toBe("Hub: degraded (3)");
});

test("priority: disabled beats everything", () => {
  const s = new StatusStore(0);
  s.setWorkerState("synced");
  s.setDisabled(true);
  s.setNotConfigured(true);
  s.setConfigError(true);
  expect(s.resolve()).toBe("disabled");
});

test("priority: not_configured beats error and transport", () => {
  const s = new StatusStore(0);
  s.setNotConfigured(true);
  s.setConfigError(true);
  s.setWorkerState("offline");
  expect(s.resolve()).toBe("not_configured");
});

test("priority: config/auth error beats transport/degraded/sync", () => {
  const s = new StatusStore(0);
  s.setConfigError(true);
  s.setWorkerState("synced");
  s.setDegraded(true);
  expect(s.resolve()).toBe("error");
});

test("priority: offline beats degraded/syncing/synced", () => {
  const s = new StatusStore(0);
  s.setWorkerState("offline");
  s.setDegraded(true);
  expect(s.resolve()).toBe("offline");
});

test("priority: degraded beats syncing and synced", () => {
  const s = new StatusStore(0);
  s.setWorkerState("syncing");
  s.setDegraded(true);
  expect(s.resolve()).toBe("degraded");
  s.setWorkerState("synced");
  expect(s.resolve()).toBe("degraded");
});

test("syncing with pending count in snapshot", () => {
  const s = new StatusStore(0);
  s.setWorkerState("syncing");
  s.setPending(42, 1234);
  const snap = s.snapshot();
  expect(snap.state).toBe("syncing");
  expect(snap.message).toBe("Hub: syncing (42)");
  expect(snap.pendingBytes).toBe(1234);
});

test("connecting/auth reported while transport not established", () => {
  const s = new StatusStore(0);
  s.setWorkerState("connecting");
  expect(s.resolve()).toBe("connecting");
  s.setDegraded(true);
  expect(s.resolve()).toBe("connecting");
  s.setWorkerState("auth");
  expect(s.resolve()).toBe("auth");
});

test("renders are coalesced to <= 2/s", async () => {
  const s = new StatusStore(500);
  let renders = 0;
  s.bindRenderContext({
    setStatus: (_k, text) => {
      renders++;
      void text;
    },
  });
  // initial bind render
  expect(renders).toBe(1);
  for (let i = 0; i < 50; i++) {
    s.setPending(i, i);
  }
  // immediate renders suppressed by the interval window
  expect(renders).toBe(1);
  await new Promise((r) => setTimeout(r, 700));
  // coalesced follow-up render shows the latest state
  expect(renders).toBe(2);
  expect(s.coalescedRenders).toBeGreaterThan(0);
  s.stop();
});

test("render only from live contexts: no context = no throw", () => {
  const s = new StatusStore(0);
  s.setWorkerState("syncing");
  s.setPending(2, 2); // no context bound; must be a no-op
  const snap = s.snapshot();
  expect(snap.state).toBe("syncing");
  s.stop();
});

test("clear() clears the footer once and is idempotent", () => {
  const s = new StatusStore(0);
  const calls: Array<string | undefined> = [];
  s.bindRenderContext({ setStatus: (_k, t) => calls.push(t) });
  s.clear();
  s.clear();
  expect(calls[calls.length - 1]).toBeUndefined();
  expect(calls.filter((c) => c === undefined).length).toBe(1);
});
