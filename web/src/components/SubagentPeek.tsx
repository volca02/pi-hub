import { useEffect, useMemo, useState } from "react";
import { api } from "../lib/api";
import { buildTranscript, type TranscriptItem } from "../lib/transcript";
import { navigate } from "../lib/router";
import { hubSocket } from "../lib/ws";
import type { EventRow, SessionSummary } from "../types";
import { SessionStateGlyph, cx } from "./ui";

/**
 * Inline window into a subagent's own hub session, rendered inside the
 * parent's Agent tool card. Children report to the hub independently (pi
 * loads pi-hub inside them); the link (sessions.parent_session_id +
 * agent_id) was booked server-side from session.link stamps.
 *
 * The transcript is not duplicated into the parent: on expand we page the
 * child's own window once and then append its live frames from the shared
 * browser socket (already carries every session the user owns). Fully
 * read-only; "open" switches to the child session proper.
 */
export function SubagentPeek({ child, agentId }: { child: SessionSummary; agentId?: string }) {
  const [open, setOpen] = useState(false);
  const [rows, setRows] = useState<EventRow[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [liveCount, setLiveCount] = useState(0);

  useEffect(() => {
    if (!open || loaded) return;
    let dead = false;
    void api
      .get<{ events: EventRow[] }>(`/sessions/${encodeURIComponent(child.id)}/events?limit=80`)
      .then((res) => {
        if (!dead) {
          setRows(res.events);
          setLoaded(true);
        }
      })
      .catch(() => {
        if (!dead) setLoaded(true);
      });
    return () => {
      dead = true;
    };
  }, [open, loaded, child.id]);

  const childId = child.id;
  useEffect(() => {
    if (!open) return;
    return hubSocket().on("session.event", (frame) => {
      if (frame.type !== "session.event" || frame.event.session_id !== childId) return;
      setRows((prev) => (prev.length === 0 ? prev : [...prev.slice(-399), frame.event]));
      setLiveCount((n) => n + 1);
    });
  }, [open, childId]);

  const items = useMemo(() => (loaded && rows.length > 0 ? buildTranscript(rows).items : []), [loaded, rows]);
  const tail: TranscriptItem[] = items.slice(-14);

  return (
    <div className="mt-1 min-w-0 rounded border border-zinc-300/60 bg-zinc-50/60 dark:border-zinc-700/60 dark:bg-zinc-900/40">
      <div className="flex min-w-0 items-center gap-1.5 px-2 py-1">
        <button
          onClick={() => setOpen((o) => !o)}
          className="flex min-w-0 flex-1 items-center gap-1.5 text-left"
          title={open ? "hide subagent activity" : "show subagent activity"}
        >
          <SessionStateGlyph busy={child.busy === true} online={child.state === "active"} />
          <span className="mono truncate text-[11px] text-zinc-600 dark:text-zinc-300">
            subagent · {child.agent_type ?? child.name?.split("#")[0] ?? "agent"}
            {child.name ? (
              <span className="opacity-60"> · {child.name}</span>
            ) : null}
          </span>
          <span className="meta ml-auto shrink-0">{open ? "less" : "more"}</span>
        </button>
        <button
          onClick={() => navigate(`/sessions/${child.id}`)}
          className="mono shrink-0 text-[11px] text-indigo-600 hover:underline dark:text-indigo-400"
          title={agentId ? `open subagent session (agent ${agentId})` : "open subagent session"}
        >
          open
        </button>
      </div>
      {open ? (
        <div className="min-w-0 border-t border-zinc-300/50 px-2 py-1 dark:border-zinc-700/50">
          {!loaded ? (
            <div className="meta py-1">loading…</div>
          ) : tail.length === 0 ? (
            <div className="meta py-1">no activity yet</div>
          ) : (
            tail.map((it) => <PeekLine key={String(it.key ?? Math.random())} item={it} />)
          )}
          {liveCount > 0 ? <div className="meta py-0.5">{liveCount} live updates</div> : null}
        </div>
      ) : null}
    </div>
  );
}

/** Compact one-line rendering: peek is a glance, not the full view. */
function PeekLine({ item }: { item: TranscriptItem }) {
  if (item.kind === "tool") {
    const done = item.toolDone;
    return (
      <div className="mono flex min-w-0 items-center gap-1.5 py-px text-[11px]">
        <span className={cx("shrink-0", done ? (item.isError ? "text-red-500" : "text-emerald-500") : "text-amber-500")}>
          {done ? (item.isError ? "✗" : "✓") : "▸"}
        </span>
        <span className="truncate opacity-80">{item.name ?? "tool"}</span>
        <span className="truncate opacity-50">{(item.args ?? "").slice(0, 90)}</span>
      </div>
    );
  }
  if (item.kind === "message") {
    const text = (item.blocks ?? [])
      .map((b) => (b.type === "text" ? b.text : b.type === "thinking" ? `thinking… ${b.text.slice(0, 60)}` : ""))
      .filter(Boolean)
      .join(" ")
      .slice(0, 160);
    if (!text) return null;
    return (
      <div className="flex min-w-0 items-baseline gap-1.5 py-px text-[11px]">
        <span className="meta shrink-0">{item.role === "user" ? "you" : "agent"}</span>
        <span className="truncate opacity-80">{text}</span>
      </div>
    );
  }
  return null;
}
