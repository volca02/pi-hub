/**
 * Per-device attention ledger. "Unread" means: a generation finished
 * (busy -> idle) while this client was not looking at that session - tab
 * hidden, or another view in front. The server cannot know what a browser
 * looked at; the browser can, and the busy gauge it already receives is
 * enough. Seen state lives in localStorage, per device, per browser.
 */
import { useSyncExternalStore } from "react";
import type { SessionSummary } from "../types";

const KEY = "pi-hub:seen";

function loadSeen(): Record<string, number> {
  try {
    return JSON.parse(
      (typeof localStorage !== "undefined" ? localStorage.getItem(KEY) : null) ?? "{}",
    ) as Record<string, number>;
  } catch {
    return {};
  }
}

let seen = loadSeen();
let unread = new Set<string>();
let version = 0;
const listeners = new Set<() => void>();
const prevBusy = new Map<string, boolean>();

function emit() {
  version += 1;
  for (const l of listeners) l();
}

/** live set for tests and non-react call sites */
export function getUnread(): Set<string> {
  return unread;
}

export function markSeen(sid: string): void {
  seen = { ...seen, [sid]: Date.now() };
  try {
    localStorage.setItem(KEY, JSON.stringify(seen));
  } catch {
    /* private mode: the dot lives for the page lifetime only */
  }
  if (unread.delete(sid)) emit();
}

/**
 * Feed every session-list update through here. Only a watched
 * busy-true -> busy-false edge marks anything, so first observations and
 * idle sessions never light dots.
 */
export function observeSessions(
  sessions: SessionSummary[],
  watching: { sid: string | null; hidden: boolean },
): void {
  let changed = false;
  for (const s of sessions) {
    const was = prevBusy.get(s.id);
    const now = !!s.busy;
    prevBusy.set(s.id, now);
    if (was === true && !now && (watching.hidden || watching.sid !== s.id)) {
      if (!unread.has(s.id)) {
        unread = new Set(unread);
        unread.add(s.id);
        changed = true;
      }
    }
  }
  if (changed) emit();
}

export function useAttention(): {
  unread: Set<string>;
  count: number;
  markSeen: typeof markSeen;
} {
  useSyncExternalStore(
    (fn) => {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    () => version,
  );
  return { unread, count: unread.size, markSeen };
}
