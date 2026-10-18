import { expect, test } from "bun:test";
import { getUnread, markSeen, observeSessions } from "../src/lib/attention";
import type { SessionSummary } from "../src/types";

function sess(id: string, busy: boolean): SessionSummary {
  return { id, busy } as unknown as SessionSummary;
}

test("a completion only marks unread when this client was not looking", () => {
  const a = sess("sa", true);
  const b = sess("sb", true);
  // first observation: no history, nothing lights up
  observeSessions([a, b], { sid: null, hidden: true });
  expect(getUnread().size).toBe(0);
  // sa finishes while the tab is hidden -> unread even though it was selected
  observeSessions([sess("sa", false), b], { sid: "sa", hidden: true });
  expect(getUnread().has("sa")).toBe(true);
  expect(getUnread().has("sb")).toBe(false);
  // opening sa clears its dot
  markSeen("sa");
  expect(getUnread().has("sa")).toBe(false);
  // visible, but looking at a different session -> still unread
  observeSessions([sess("sb", false)], { sid: "sa", hidden: false });
  expect(getUnread().has("sb")).toBe(true);
  // finishing in the session you are watching is never unread
  const c = sess("sc", true);
  observeSessions([c], { sid: "sc", hidden: false });
  observeSessions([sess("sc", false)], { sid: "sc", hidden: false });
  expect(getUnread().has("sc")).toBe(false);
});
