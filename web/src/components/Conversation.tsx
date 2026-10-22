import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { api, errMsg } from "../lib/api";
import { SubagentPeek } from "./SubagentPeek";
import { navigate } from "../lib/router";
import { buildTranscript, liveAfter, transcriptText } from "../lib/transcript";
import { Markdown } from "./Markdown";
import type { Transcript, TranscriptItem } from "../lib/transcript";
import type { Command, EventRow, SessionSummary, SlashCommand } from "../types";
import { Badge, Button, Collapsible, CopyButton, Icon, SessionStateGlyph, Spinner, cx } from "./ui";
import { fmtTime, relTime, sessionLabel } from "../lib/util";
import { settings } from "../lib/settings";
import { highlight, looksLikeDiff } from "../lib/hl";
import { presentAgentProgress, presentTool, type ToolPresentation } from "../lib/toolformat";
import { DiffView } from "./DiffView";

const PAGE = 200;

interface Loaded {
  events: EventRow[];
  hasMore: boolean;
}

export default function Conversation({
  session,
  refreshKey,
  wsConnected,
  registerTail,
  commands,
  capabilities,
  busy,
  onInterrupt,
  onArchive,
  onCommandsChanged,
  onPiCommands,
  allSessions,
  sendTick,
}: {
  session: SessionSummary;
  /** every session the user owns: subagent cards resolve children here */
  allSessions: SessionSummary[];
  refreshKey: number;
  /** browser socket health: the header says "reconnecting" when it is down */
  wsConnected: boolean;
  registerTail: (fn: (ev: EventRow) => void) => void;
  commands: Command[];
  capabilities: string[];
  busy: boolean;
  onInterrupt: () => void;
  onArchive: () => void;
  onCommandsChanged: () => void;
  /** pi's accessible slash-command registry (agent.commands stamps) */
  onPiCommands: (cmds: SlashCommand[]) => void;
  /** bumps on every send from the composer: re-engages the bottom stick */
  sendTick: number;
}) {
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const [loaded, setLoaded] = useState<Loaded>({ events: [], hasMore: false });
  const [live, setLive] = useState<EventRow[]>([]);
  const [loading, setLoading] = useState(false);
  const [older, setOlder] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [showSearch, setShowSearch] = useState(false);
  const [seek, setSeek] = useState<number | null>(null);

  const scrollRef = useRef<HTMLDivElement>(null);
  const atBottom = useRef(true);
  const loadedRef = useRef(loaded);
  loadedRef.current = loaded;

  /* rebuilt only when the row set changes: a plain IIFE here re-derived the
     whole transcript on every parent re-render (session list refreshes, tick
     updates), which is what reflowed the entire conversation */
  const rowKey = `${loaded.events.length}:${loaded.events[0]?.id ?? 0}:${live.length}:${live[live.length - 1]?.id ?? 0}`;
  const transcript: Transcript = useMemo(() => {
    const all = loaded.events.concat(live);
    const seen = new Set<number>();
    const rows = all.filter((e) => (seen.has(e.id) ? false : (seen.add(e.id), true)));
    rows.sort((a, b) => a.id - b.id);
    return buildTranscript(rows);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rowKey]);

  /* search jump: pull the window of history that ENDS at the hit (the
     `before` cursor is exclusive, so ask for one past it), then let the
     effect below scroll the hit into view once the blocks exist */
  async function jumpTo(eventId: number) {
    try {
      const res = await api.get<{ events: EventRow[]; has_more?: boolean }>(
        `/sessions/${encodeURIComponent(session.id)}/events?limit=${PAGE}&before=${eventId + 1}`,
      );
      setLive([]);
      setLoaded({
        events: Array.isArray(res?.events) ? res.events : [],
        hasMore: res?.has_more ?? true,
      });
      atBottom.current = false;
      setSeek(eventId);
    } catch (e) {
      setError(errMsg(e));
    }
  }

  useEffect(() => {
    if (seek == null || loading) return;
    const el = scrollRef.current?.querySelector(`[data-eids~="e${seek}"]`);
    if (!el) return;
    setSeek(null);
    el.scrollIntoView({ block: "center" });
    el.classList.add("ring-2", "ring-violet-500");
    window.setTimeout(() => el.classList.remove("ring-2", "ring-violet-500"), 1800);
  }, [seek, loading, loaded]);

  /* switching sessions: the live tail belongs to the old session - drop it.
     A refreshKey refetch does NOT clear (see merge note below). */
  useEffect(() => {
    setLive([]);
  }, [session.id]);

  /* initial page */
  useEffect(() => {
    let alive = true;
    setLoading(true);
    setError(null);
    api
      .get<{ events: EventRow[]; has_more?: boolean }>(
        `/sessions/${encodeURIComponent(session.id)}/events?limit=${PAGE}`,
      )
      .then((res) => {
        if (!alive) return;
        const events = Array.isArray(res?.events) ? res.events : [];
        setLoaded({ events, hasMore: res.has_more ?? events.length >= PAGE });
        /* A refetch is a truth-sync point, not a blackout. Clearing live
           here made the transcript shrink mid-stream: the scroller lost its
           bottom (bug81: "scroll lock broken again") and streamed content
           vanished until the window landed. Merge instead: live rows the
           snapshot now contains (or pages under) die by the liveAfter rules,
           raced rows stay (see liveAfter). */
        const ids = new Set(events.map((e) => e.id));
        const real = events.filter((e) => e.id >= 0);
        const min = real.length ? real[0].id : null;
        setLive((prev) => {
          const next = liveAfter(prev, { ids, min });
          return next.length === prev.length ? prev : next;
        });
      })
      .catch((e: unknown) => alive && setError(errMsg(e)))
      .finally(() => alive && setLoading(false));
    return () => {
      alive = false;
    };
  }, [session.id, refreshKey]);

  /* live events from the browser socket, batched: pi streams ~30 deltas/s and
     every setState re-renders + re-pins the transcript. One flush per ~90ms
     keeps the view current without a layout storm (blinking scrollbars, jank) */
  useEffect(() => {
    let pending: EventRow[] = [];
    let timer: number | null = null;
    const flush = () => {
      timer = null;
      const batch = pending;
      pending = [];
      if (batch.length === 0) return;
      setLive((prev) => {
        const ids = new Set(prev.map((e) => e.id));
        const fresh = batch.filter((e) => !ids.has(e.id));
        return fresh.length ? prev.concat(fresh) : prev;
      });
    };
    registerTail((ev) => {
      if (ev.session_id !== session.id) return;
      pending.push(ev);
      if (timer === null) timer = window.setTimeout(flush, 90);
    });
    return () => {
      if (timer !== null) window.clearTimeout(timer);
      registerTail(() => undefined);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [session.id]);

  async function loadOlder() {
    const first = loadedRef.current.events[0];
    if (!first) return;
    setOlder(true);
    try {
      const res = await api.get<{ events: EventRow[]; has_more?: boolean }>(
        `/sessions/${encodeURIComponent(session.id)}/events?limit=${PAGE}&before=${first.id}`,
      );
      const olderEvents = Array.isArray(res?.events) ? res.events : [];
      setLoaded((prev) => ({
        events: olderEvents.concat(prev.events),
        hasMore: res.has_more ?? olderEvents.length >= PAGE,
      }));
    } catch (e) {
      setError(errMsg(e));
    } finally {
      setOlder(false);
    }
  }

  const onScroll = () => {
    const el = scrollRef.current;
    if (!el) return;
    atBottom.current = el.scrollHeight - el.scrollTop - el.clientHeight < 120;
    /* infinite scroll up: reading history should not require discovering a
       button at the far end of the scroll area */
    if (el.scrollTop < 240 && loaded.hasMore && !older && !loading) void loadOlder();
  };

  /* stick-to-bottom follow. The old version keyed off a content hash and
     missed every height change that added no content: expanded tool cards,
     disclosure toggles, images, window/keyboard resizes. Watch the DOM
     instead: any mutation in the stream or resize of the box re-pins the
     view when (and only when) the user is already at the bottom. Scrolling
     up flips atBottom via onScroll, and that flips next follow to a no-op -
     the user's intent always wins the race. rAF-throttled: a streaming
     transcript mutates per frame, a scroll belongs once per frame. */
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    let raf = 0;
    const follow = () => {
      raf = 0;
      if (atBottom.current) el.scrollTop = el.scrollHeight;
    };
    const mo = new MutationObserver(() => {
      if (!raf) raf = requestAnimationFrame(follow);
    });
    mo.observe(el, { childList: true, subtree: true, characterData: true });
    const ro = new ResizeObserver(follow);
    ro.observe(el);
    return () => {
      mo.disconnect();
      ro.disconnect();
      if (raf) cancelAnimationFrame(raf);
    };
  }, []);

  /* a freshly opened view starts at its bottom edge, where live is; a
     send re-engages the stick even after reading history, so the message
     you just wrote is always the thing you land on */
  useEffect(() => {
    atBottom.current = true;
    const el = scrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [session.id, sendTick]);

  const gap = transcript.gap || session.gap;

  /* hub-held commands that still deserve a transcript echo (see QueuedEcho).
     Includes `executing`: between dispatch and pi consuming the message the
     command is the only proof it exists — completion (text-matched on the
     consumed user message) removes the echo exactly when the real bubble
     appears. Until then, hide echoes whose text already shows as a user
     bubble (legacy flows complete at turn end, not consumption). */
  /* pi's accessible command registry, forwarded to the composer menu */
  const piCommands = useMemo(() => {
    const it = transcript.items.find((i) => i.kind === "agent.commands");
    const c = it?.payload?.commands;
    return Array.isArray(c) ? (c as SlashCommand[]) : [];
  }, [transcript]);
  useEffect(() => onPiCommands(piCommands), [piCommands, onPiCommands]);

  const normText = (s: string) => s.replace(/\s+/g, " ").trim().slice(0, 120);
  /* prefix keys: snapshot and chain text is capped (8 KB), so a long prompt's
     bubble may be truncated while the command payload holds the full text -
     comparing full strings would strand the echo forever */
  const userBubbles = useMemo(
    () =>
      new Set(
        transcript.items
          .filter((i) => i.kind === "message" && i.role === "user")
          .map((i) => normText((i.blocks ?? []).filter((b) => b.type === "text").map((b) => b.text).join(" "))),
      ),
    [transcript],
  );
  /* pi's queue_update stamp is the sole queue truth once delivered: pi
     shows queued items itself. Only the hub-side backlog (not yet handed to
     pi) deserves an echo here. */
  const queued = commands
    .filter(
      (c) =>
        c.kind === "prompt" &&
        ["pending", "dispatched"].includes(c.status) &&
        !userBubbles.has(normText(typeof c.payload?.text === "string" ? c.payload.text : "")),
    )
    .sort((a, b) => (a.position ?? 0) - (b.position ?? 0));
  const others = commands.filter(
    (c) => c.kind !== "prompt" && ["pending", "dispatched", "acknowledged", "executing", "failed", "unknown"].includes(c.status),
  );

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <header className="flex min-w-0 shrink-0 items-center gap-2 border-b border-zinc-200 px-3 py-1.5 dark:border-zinc-800">
        <h1 className="max-w-[45%] shrink-0 truncate text-[13px] font-semibold leading-none" title={sessionLabel(session)}>
          {sessionLabel(session)}
        </h1>
        <SessionStateGlyph busy={session.busy === true} online={session.state === "active"} />
        {session.parent_session_id ? (
          <button
            onClick={() => navigate(`/sessions/${session.parent_session_id}`)}
            className="mono shrink-0 rounded-full border border-violet-500/40 bg-violet-500/10 px-1.5 py-px text-[10px] text-violet-700 hover:bg-violet-500/20 dark:text-violet-300"
            title={`spawned by: ${session.parent_name ?? "parent session"}`}
          >
            subagent · {session.agent_type ?? "agent"} ↩
          </button>
        ) : null}
        {session.state === "active" ? null : (
          <span
            className={cx(
              "mono shrink-0 rounded px-1 py-0.5 text-[9px]",
              session.state === "offline" ? "bg-red-500/10 text-red-500" : "bg-amber-500/10 text-amber-600 dark:text-amber-400",
            )}
            title={
              session.state === "offline"
                ? `Pi is not connected to this session (last event ${relTime(session.last_event_at)}); prompts wait on the hub until it returns`
                : `Pi is connected but viewing another session (last event ${relTime(session.last_event_at)})`
            }
          >
            {session.state}
          </span>
        )}
        {wsConnected ? null : (
          <span
            className="mono shrink-0 rounded bg-amber-500/10 px-1 py-0.5 text-[9px] text-amber-500"
            title="This browser lost the hub socket; it reconnects and refetches automatically"
          >
            reconnecting
          </span>
        )}
        <div
          className="mono min-w-0 flex-1 truncate text-[10px] leading-none text-zinc-500 dark:text-zinc-400"
          title={`${session.machine_name || "—"} · ${session.cwd || "—"} · model ${session.model || "—"}${session.thinking_level ? ` · think ${session.thinking_level}` : ""} · last event ${relTime(session.last_event_at)}`}
        >
          {session.machine_name || "—"} · {session.cwd || "—"}
          {session.model ? ` · ${session.model}` : ""} · {relTime(session.last_event_at)}
        </div>
        <CopyLinkButton />
        <button
          type="button"
          onClick={() => setShowSearch((v) => !v)}
          title="Search this transcript"
          aria-label="Search this transcript"
          className="shrink-0 rounded p-1 text-zinc-400 hover:bg-zinc-200/60 hover:text-zinc-700 dark:hover:bg-zinc-800 dark:hover:text-zinc-300"
        >
          <Icon kind="search" className="size-3.5" />
        </button>
        <button
          type="button"
          onClick={onArchive}
          title={session.archived ? "Bring this session back" : "Archive (hide) this session"}
          className="shrink-0 rounded px-1.5 py-1 text-[10px] text-zinc-400 hover:bg-zinc-200/60 hover:text-zinc-700 dark:hover:bg-zinc-800 dark:hover:text-zinc-300"
        >
          {session.archived ? "unarchive" : "archive"}
        </button>
        {capabilities.includes("interrupt") && (session.busy || busy) ? (
          <Button
            variant="danger"
            size="sm"
            className="shrink-0"
            tooltip="Abort what Pi is generating right now"
            onClick={onInterrupt}
          >
            ■ stop
          </Button>
        ) : null}
      </header>

      {showSearch ? <SearchBox sid={session.id} onJump={jumpTo} onClose={() => setShowSearch(false)} /> : null}

      {gap ? (
        <div className="border-b border-amber-500/40 bg-amber-500/10 px-3 py-1.5 text-xs text-amber-700 dark:text-amber-400">
          <strong>History incomplete.</strong> Events were lost or trimmed; the transcript below is
          not authoritative for the missing range.
        </div>
      ) : null}

      {error ? (
        <div className="border-b border-red-500/40 bg-red-500/10 px-3 py-1.5 text-xs text-red-600 dark:text-red-400">
          {error}
        </div>
      ) : null}

      <div
        ref={scrollRef}
        onScroll={onScroll}
        className="min-h-0 flex-1 space-y-2 overflow-y-auto overscroll-contain px-3 py-3"
      >
        {loading ? (
          <p className="meta flex items-center gap-2">
            <Spinner /> loading events…
          </p>
        ) : null}

        {!loading && loaded.hasMore ? (
          <div className="flex justify-center">
            <Button size="sm" onClick={loadOlder} disabled={older}>
              {older ? <Spinner /> : null} Load older events
            </Button>
          </div>
        ) : null}

        {!loading && transcript.items.length === 0 ? (
          <p className="meta">No events recorded for this session yet.</p>
        ) : null}

        {transcript.items

          .map((item) => (
            <div
              key={item.key}
              data-eids={item.events.map((e) => `e${e.id}`).join(" ")}
              className="min-w-0 scroll-mt-2"
            >
              <Item item={item} allSessions={allSessions} />
            </div>
          ))}

        {queued.map((c) => (
          <QueuedEcho
            key={c.id}
            cmd={c}
            onCancel={async () => {
              try {
                await api.post(`/commands/${encodeURIComponent(c.id)}/cancel`);
              } catch (e) {
                /* surfaced on next commands refresh as error state */
              }
              onCommandsChanged();
            }}
          />
        ))}
        {others.map((c) => (
          <div key={c.id} className="meta flex justify-center">
            {c.kind} · {c.status}
            {c.error ? ` · ${c.error}` : ""}
          </div>
        ))}
      </div>
    </div>
  );
}

/* hub-side echoes for commands the hub still holds: a sent prompt that Pi has
   not picked up yet must be visible in the transcript, not in a badge strip */
function QueuedEcho({ cmd, onCancel }: { cmd: Command; onCancel: () => void }) {
  const text = typeof cmd.payload?.text === "string" ? (cmd.payload.text as string) : "";
  const sending = cmd.status !== "pending";
  // only the undelivered hub backlog echoes here; once pi has the message its
  // agent.queue stamp owns the UI, so there is no mode guessing left
  const label = sending
    ? "sent to pi"
    : `queued${typeof cmd.position === "number" ? ` · #${cmd.position}` : ""}`;
  return (
    <div className="rounded-lg border border-dashed border-indigo-400/50 bg-indigo-500/5 px-2.5 py-1.5">
      <div className="flex items-center gap-2">
        <span className="meta inline-flex items-center gap-1.5 text-indigo-500 dark:text-indigo-400">
          <Icon kind="hourglass" className="size-3" />
          {label}
        </span>
        {!sending ? (
          <Button size="sm" variant="ghost" className="ml-auto" onClick={onCancel}>
            cancel
          </Button>
        ) : null}
      </div>
      <p className="msg mt-0.5 line-clamp-3 text-zinc-600 dark:text-zinc-400">{text}</p>
    </div>
  );
}

const Item = memo(function Item({ item, allSessions }: { item: TranscriptItem; allSessions: SessionSummary[] }) {
  switch (item.kind) {
    case "message":
      return <MessageItem item={item} />;
    case "tool":
      return <ToolItem item={item} allSessions={allSessions} />;
    case "agent.commands":
      return null; /* registry feeds the composer menu, never the transcript */
    case "history.gap":
      return (
        <div className="mono rounded border border-amber-500/40 bg-amber-500/10 px-2 py-1 text-[11px] text-amber-700 dark:text-amber-400">
          history gap: seq {item.gap?.from} → {item.gap?.to}
        </div>
      );
    case "session.compact":
      return (
        <div className="my-1 flex items-center gap-2" title="context was compacted by pi">
          <div className="h-px flex-1 bg-violet-500/30" />
          <span className="mono text-[10px] text-violet-600 dark:text-violet-400">
            ⧉ compacted{typeof item.payload?.reason === "string" ? ` · ${item.payload.reason}` : ""} · {fmtTime(item.ts)}
          </span>
          <div className="h-px flex-1 bg-violet-500/30" />
        </div>
      );
    case "user.queued": {
      /* legacy shim: per-item chips from pre-agent.queue bundles, consumed
         when the user echo lands (handled in the transcript reducer) */
      const text = String(item.payload?.text ?? "");
      const label = String(item.payload?.label ?? "queued in pi");
      return <QueueChip label={label} text={text} />;
    }
    case "agent.queue": {
      /* pi's authoritative snapshot: newest stamp replaced the old one, so
         this always shows pi's actual queue and nothing else */
      const st = Array.isArray(item.payload?.steering) ? (item.payload.steering as string[]) : [];
      const fu = Array.isArray(item.payload?.follow_up) ? (item.payload.follow_up as string[]) : [];
      return (
        <div className="flex flex-col gap-1">
          {st.map((t, i) => (
            <QueueChip key={`s${i}`} label={`steering pi · #${i + 1}`} text={String(t)} />
          ))}
          {fu.map((t, i) => (
            <QueueChip key={`f${i}`} label={`follow-up queued in pi · #${i + 1}`} text={String(t)} />
          ))}
        </div>
      );
    }
    case "session.compacting":
      return (
        <div className="my-1 flex items-center gap-2" title={typeof item.payload?.reason === "string" ? `compaction started: ${item.payload.reason}` : "compaction started"}>
          <div className="h-px flex-1 bg-violet-500/30" />
          <span className="meta inline-flex items-center gap-1.5 text-violet-600 dark:text-violet-400">
            <Icon kind="spinner" className="size-3 animate-spin" />
            compacting{typeof item.payload?.reason === "string" ? ` · ${item.payload.reason}` : ""}
          </span>
          <div className="h-px flex-1 bg-violet-500/30" />
        </div>
      );
    case "error":
      return (
        <div className="mono rounded border border-red-500/40 bg-red-500/10 px-2 py-1 text-[11px] text-red-600 dark:text-red-400">
          error: {String(item.payload?.message ?? JSON.stringify(item.payload ?? {}))}
        </div>
      );
    case "agent.state":
      return (
        <div className="meta flex items-center gap-1.5 py-0.5">
          <span className={cx("h-1.5 w-1.5 rounded-full", item.busy ? "bg-amber-500" : "bg-emerald-500")} />
          agent {item.busy ? "busy" : "idle"} · {fmtTime(item.ts)}
          {typeof item.payload?.err === "string" && item.payload.err ? (
            <span className="truncate text-red-500" title={item.payload.err}>
              · {item.payload.err}
            </span>
          ) : null}
        </div>
      );
    case "session.meta":
      return (
        <div className="mono text-[10px] text-zinc-500">
          meta ·{" "}
          {Object.entries(item.payload ?? {})
            .filter(([, v]) => v !== null && v !== undefined)
            .map(([k, v]) => `${k}=${String(v)}`)
            .join(" ") || "—"}
        </div>
      );
    default:
      return null;
  }
});

function QueueChip({ label, text }: { label: string; text: string }) {
  return (
    <div className="rounded-lg border border-dashed border-indigo-400/50 bg-indigo-500/5 px-2.5 py-1.5">
      <span className="meta inline-flex items-center gap-1.5 text-indigo-500 dark:text-indigo-400">
        <Icon kind="hourglass" className="size-3" />
        {label}
      </span>
      <p className="msg mt-0.5 line-clamp-3 text-zinc-600 dark:text-zinc-400">{text}</p>
    </div>
  );
}

function MessageItem({ item }: { item: TranscriptItem }) {
  const isUser = item.role === "user";
  const thinking = (item.blocks ?? []).filter((b) => b.type === "thinking");
  const text = transcriptText(item);
  const streaming = !item.finalized;

  return (
    <article
      className={cx(
        "min-w-0",
        isUser
          ? "rounded-lg border border-indigo-500/30 bg-indigo-500/5 px-2.5 py-2"
          : "border-l-2 border-indigo-500/40 py-1 pl-3",
      )}
    >
      <header className="mb-1 flex flex-wrap items-center gap-1.5">
        <span
          className={cx(
            "inline-flex items-center",
            isUser ? "text-indigo-600 dark:text-indigo-400" : "text-zinc-600 dark:text-zinc-300",
          )}
          title={isUser ? "you" : "Pi"}
        >
          <Icon kind={isUser ? "user" : "pi"} className="size-4" />
        </span>
        {item.model ? <Badge tone="zinc">{item.model}</Badge> : null}
        {item.source ? <Badge tone="sky">{item.source}</Badge> : null}
        {item.usage ? (
          <span className="meta">
            {item.usage.input ?? 0}↑ {item.usage.output ?? 0}↓
            {typeof item.usage.cost === "number" ? ` $${item.usage.cost.toFixed(4)}` : ""}
          </span>
        ) : null}
        <span className="meta ml-auto">{fmtTime(item.ts)}</span>
        {text ? <CopyButton text={text} label="copy" /> : null}
      </header>

      {thinking.length > 0 ? (
        <Collapsible
          className="mb-1.5"
          defaultOpen={settings().thinkingOpen}
          summary={
            <span className="meta inline-flex items-center gap-1">
              <Icon kind="brain" className="size-3 opacity-70" />
              thinking ({thinking.reduce((n, b) => n + b.text.length, 0)} chars)
            </span>
          }
        >
          {thinking.map((b, i) => (
            /* thinking prose is markdown (lists, emphasis, code): rendering it
               raw left literal ** and - scattered through the block */
            <div key={i} className="text-zinc-500 dark:text-zinc-400">
              <Markdown text={b.text} />
            </div>
          ))}
        </Collapsible>
      ) : null}

      {isUser ? (
        <p className="msg">
          {text}
          {streaming ? <span className="ml-0.5 inline-block animate-pulse">▋</span> : null}
        </p>
      ) : (
        <div>
          <Markdown text={text} />
          {streaming ? <span className="ml-0.5 inline-block animate-pulse">▋</span> : null}
        </div>
      )}
    </article>
  );
}

function ToolItem({ item, allSessions }: { item: TranscriptItem; allSessions: SessionSummary[] }) {
  /* what starts expanded is a user setting: everything, code edits only
     (source work belongs in plain sight), or nothing */
  const expand = settings().toolExpand;
  const opensOpen =
    expand === "all" ||
    (expand === "code" && ["edit", "write"].includes((item.name ?? "").toLowerCase()));
  const updates = item.updates ?? [];
  const output = [updates.join("\n"), item.output ?? ""].filter(Boolean).join("\n");
  const base = useMemo(
    () => presentTool(item.name ?? "", item.args ?? "", output),
    [item.name, item.args, output],
  );
  /* agent/subagent progress blobs are state objects: render a live status
     line + final report, never the raw JSON wall */
  const ag =
    presentAgentProgress(updates.length ? updates[updates.length - 1] : undefined) ??
    (item.toolDone ? presentAgentProgress(item.output) : null);
  /* Agent tool card: pi-subagents stamps result.details.agentId (carried on
     the tool.end payload, live and durable). The child session carries the
     same id - matching them turns this card into a live window into the
     subagent's own hub session. */
  const agentId = item.agentId;
  const child = agentId
    ? allSessions.find(
        (s) => s.agent_id === agentId || (s.name?.split("#")[1] && agentId.startsWith(s.name.split("#")[1]!)),
      )
    : undefined;
  const pres: ToolPresentation = ag
    ? {
        title: ag.title,
        cmd: ag.cmd,
        bodyKind: "text",
        body: ag.body,
        preview: ag.preview,
      }
    : base;
  return (
    <div
      className={cx(
        "min-w-0 rounded-md border px-2.5 py-1.5",
        item.isError
          ? "border-red-500/40 bg-red-500/10"
          : "border-zinc-300/70 bg-zinc-300/30 dark:border-zinc-700/60 dark:bg-zinc-800/60",
      )}
    >
      <Collapsible
        defaultOpen={opensOpen}
        summary={
          /* flex-1: the summary's own box only ever wraps its content, so an
           * ml-auto clock inside it hugs the preview text and the clock column
           * staggers card to card. Fill the row and the clock lands right. */
          <span className="flex min-w-0 flex-1 items-center gap-1.5">
            <Icon kind="wrench" className="size-3 opacity-60" />
            <span
              className="mono truncate text-[11px] font-semibold text-sky-800 dark:text-sky-300"
              title={pres.title}
            >
              {pres.title}
            </span>
            <Badge tone={item.toolDone ? (item.isError ? "red" : "green") : "amber"}>
              {item.toolDone ? (item.isError ? "error" : "done") : "running"}
            </Badge>
            {pres.preview ? (
              <span className="meta hidden max-w-[34%] truncate sm:inline" title={pres.preview}>
                {pres.preview}
              </span>
            ) : null}
            <span className="meta ml-auto shrink-0">{fmtTime(item.ts)}</span>
          </span>
        }
      >
        {pres.cmd ? (
          <pre className="mono my-0.5 overflow-x-auto text-[11px] font-semibold leading-snug whitespace-pre-wrap text-zinc-800 dark:text-zinc-200">
            {pres.cmd}
          </pre>
        ) : null}
        {pres.bodyKind === "diff" ? (
          <DiffView text={pres.body} className="mt-1 rounded bg-black/5 p-1.5 dark:bg-black/30" />
        ) : pres.body ? (
          /* expanded bodies grow to content: the page scrolls, nested scroll
             areas inside a bubble are a UX dead end on touch */
          <ToolPre text={pres.body} lang={pres.bodyKind === "code" ? pres.lang : undefined} max="" />
        ) : null}
      </Collapsible>
      {child ? <SubagentPeek child={child} agentId={agentId} /> : null}
    </div>
  );
}

/* tool payload block: unified diffs get line coloring, everything else gets
   syntax highlighting when confidence allows, plain monospace otherwise */
function ToolPre({ text, lang, max }: { text: string; lang?: string; max: string }) {
  if (lang === undefined && looksLikeDiff(text)) {
    return <DiffView text={text} className={cx("mt-0.5 rounded bg-black/5 p-1.5 dark:bg-black/30", max)} />;
  }
  return <ToolHl text={text} lang={lang} max={max} />;
}

function ToolHl({ text, lang, max }: { text: string; lang?: string; max: string }) {
  const html = useMemo(() => highlight(text, lang), [text, lang]);
  return (
    <pre
      className={cx(
        "mono overflow-auto rounded bg-black/5 p-1.5 text-[11px] leading-snug whitespace-pre-wrap dark:bg-black/30",
        max,
      )}
    >
      {html ? <code dangerouslySetInnerHTML={{ __html: html }} /> : text}
    </pre>
  );
}

/* ------------------------------------ search ---- */

interface SearchHit {
  event_id: number;
  kind: string;
  created_at: string;
  snippet: string;
}

/**
 * Trigram search over this session's stored transcript. The server marks
 * the matched span with \u0001 characters; odd fragments become <mark>.
 * Clicking a hit pages the transcript to a window that contains it.
 */
function SearchBox({ sid, onJump, onClose }: { sid: string; onJump: (id: number) => void; onClose: () => void }) {
  const [q, setQ] = useState("");
  const [hits, setHits] = useState<SearchHit[] | null>(null);
  const [searching, setSearching] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    inputRef.current?.focus();
  }, []);

  useEffect(() => {
    const term = q.trim();
    if (term.length < 3) {
      setHits(null);
      return;
    }
    let alive = true;
    setSearching(true);
    const t = window.setTimeout(() => {
      api
        .get<{ results: SearchHit[] }>(
          `/sessions/${encodeURIComponent(sid)}/search?q=${encodeURIComponent(term)}`,
        )
        .then((res) => alive && setHits(Array.isArray(res?.results) ? res.results : []))
        .catch(() => alive && setHits([]))
        .finally(() => alive && setSearching(false));
    }, 250);
    return () => {
      alive = false;
      window.clearTimeout(t);
    };
  }, [q, sid]);

  return (
    <div
      className="border-b border-black/10 bg-raised px-3 py-1.5 dark:border-white/10"
      onKeyDown={(e) => {
        if (e.key === "Escape") onClose();
      }}
    >
      <input
        ref={inputRef}
        value={q}
        onChange={(e) => setQ(e.target.value)}
        placeholder="search transcript… (3+ characters)"
        className="w-full rounded-md border border-black/10 bg-panel px-2 py-1 text-xs outline-none focus:border-violet-500 dark:border-white/10"
      />
      {searching ? (
        <p className="meta mt-1 flex items-center gap-1.5">
          <Spinner /> searching…
        </p>
      ) : null}
      {hits && hits.length === 0 && q.trim().length >= 3 ? (
        <p className="meta mt-1">no matches</p>
      ) : null}
      {hits && hits.length > 0 ? (
        <ul className="mt-1 max-h-64 space-y-1 overflow-y-auto">
          {hits.map((h) => (
            <li key={`${h.event_id}:${h.kind}`}>
              <button
                className="block w-full rounded-md border border-black/5 px-2 py-1 text-left text-xs hover:border-violet-500/50 dark:border-white/5"
                onClick={() => {
                  onJump(h.event_id);
                  onClose();
                }}
              >
                <span className="meta flex items-center gap-2">
                  <Icon kind={h.kind.startsWith("tool") ? "terminal" : h.kind === "message.end" ? "message" : "sparkle"} className="size-3" />
                  {h.kind}
                  <span className="ml-auto">{relTime(h.created_at)}</span>
                </span>
                <span className="msg mt-0.5 block truncate text-zinc-600 dark:text-zinc-400">
                  {h.snippet.split("\u0001").map((part, i) =>
                    i % 2 ? (
                      <mark key={i} className="rounded-sm bg-violet-500/30 text-inherit">
                        {part}
                      </mark>
                    ) : (
                      part
                    ),
                  )}
                </span>
              </button>
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}

/* -------------------------------- copy link ---- */

/** Copies a direct link to this session; works for anyone who can log in. */
function CopyLinkButton() {
  const [copied, setCopied] = useState(false);
  return (
    <button
      type="button"
      title="Copy link to this session"
      className="shrink-0 rounded px-1.5 py-1 text-[10px] text-zinc-400 hover:bg-zinc-200/60 hover:text-zinc-700 dark:hover:bg-zinc-800 dark:hover:text-zinc-300"
      onClick={async () => {
        try {
          await navigator.clipboard.writeText(window.location.href);
          setCopied(true);
          window.setTimeout(() => setCopied(false), 1200);
        } catch {
          /* clipboard blocked (http + no permission): nothing sane to do */
        }
      }}
    >
      {copied ? "copied" : "link"}
    </button>
  );
}
