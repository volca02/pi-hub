import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { api, errMsg } from "../lib/api";
import { buildTranscript, transcriptText } from "../lib/transcript";
import { Markdown } from "./Markdown";
import type { Transcript, TranscriptItem } from "../lib/transcript";
import type { EventRow, SessionSummary } from "../types";
import { Badge, Button, Collapsible, CopyButton, Spinner, cx } from "./ui";
import { fmtTime, relTime } from "../lib/util";

const PAGE = 200;

interface Loaded {
  events: EventRow[];
  hasMore: boolean;
}

export default function Conversation({
  session,
  refreshKey,
  registerTail,
}: {
  session: SessionSummary;
  refreshKey: number;
  registerTail: (fn: (ev: EventRow) => void) => void;
}) {
  const [loaded, setLoaded] = useState<Loaded>({ events: [], hasMore: false });
  const [live, setLive] = useState<EventRow[]>([]);
  const [loading, setLoading] = useState(false);
  const [older, setOlder] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const scrollRef = useRef<HTMLDivElement>(null);
  const atBottom = useRef(true);
  const loadedRef = useRef(loaded);
  loadedRef.current = loaded;

  const transcript: Transcript = (() => {
    const all = loaded.events.concat(live);
    const seen = new Set<number>();
    const rows = all.filter((e) => (seen.has(e.id) ? false : (seen.add(e.id), true)));
    rows.sort((a, b) => a.id - b.id);
    return buildTranscript(rows);
  })();

  /* initial page */
  useEffect(() => {
    let alive = true;
    setLoading(true);
    setError(null);
    setLive([]);
    api
      .get<{ events: EventRow[] }>(`/sessions/${encodeURIComponent(session.id)}/events?limit=${PAGE}`)
      .then((res) => {
        if (!alive) return;
        const events = Array.isArray(res?.events) ? res.events : [];
        setLoaded({ events, hasMore: events.length >= PAGE });
      })
      .catch((e: unknown) => alive && setError(errMsg(e)))
      .finally(() => alive && setLoading(false));
    return () => {
      alive = false;
    };
  }, [session.id, refreshKey]);

  /* live events from the browser socket */
  useEffect(() => {
    registerTail((ev) => {
      if (ev.session_id !== session.id) return;
      setLive((prev) => (prev.some((e) => e.id === ev.id) ? prev : [...prev, ev]));
    });
    return () => registerTail(() => undefined);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [session.id]);

  async function loadOlder() {
    const first = loadedRef.current.events[0];
    if (!first) return;
    setOlder(true);
    try {
      const res = await api.get<{ events: EventRow[] }>(
        `/sessions/${encodeURIComponent(session.id)}/events?limit=${PAGE}&before=${first.id}`,
      );
      const olderEvents = Array.isArray(res?.events) ? res.events : [];
      setLoaded((prev) => ({
        events: olderEvents.concat(prev.events),
        hasMore: olderEvents.length >= PAGE,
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
    atBottom.current = el.scrollHeight - el.scrollTop - el.clientHeight < 48;
  };

  const streamKey = (() => {
    const last = transcript.items[transcript.items.length - 1];
    if (!last) return 0;
    return (
      last.key +
      ":" +
      (last.blocks?.reduce((n, b) => n + b.text.length, 0) ??
        last.updates?.reduce((n, u) => n + u.length, 0) ??
        last.events.length)
    );
  })();

  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (el && atBottom.current) el.scrollTop = el.scrollHeight;
  }, [streamKey]);

  const gap = transcript.gap || session.gap;

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <header className="shrink-0 border-b border-zinc-200 px-3 py-2 dark:border-zinc-800">
        <div className="flex items-baseline gap-2">
          <h1 className="truncate text-sm font-semibold">
            {session.name || session.native_id || "session"}
          </h1>
          <Badge tone={session.state === "active" ? "green" : session.state === "offline" ? "amber" : "zinc"}>
            {session.state}
          </Badge>
        </div>
        <div className="mono mt-0.5 flex flex-wrap gap-x-3 gap-y-0.5">
          <span title="machine">{session.machine_name || "—"}</span>
          <span title="cwd" className="max-w-[46ch] truncate">
            {session.cwd || "—"}
          </span>
          <span title="model">{session.model || "—"}</span>
          {session.thinking_level ? <span title="thinking">think: {session.thinking_level}</span> : null}
          <span title="last event">last event {relTime(session.last_event_at)}</span>
        </div>
      </header>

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
        className="min-h-0 flex-1 space-y-2 overflow-y-auto px-3 py-3"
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

        {transcript.items.map((item) => (
          <Item key={item.key} item={item} />
        ))}
      </div>
    </div>
  );
}

function Item({ item }: { item: TranscriptItem }) {  switch (item.kind) {
    case "message":
      return <MessageItem item={item} />;
    case "tool":
      return <ToolItem item={item} />;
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
      const t = typeof item.payload?.text === "string" ? (item.payload.text as string) : "";
      const mode = item.payload?.mode === "steer" ? "steer pending" : "queued";
      return (
        <div className="rounded-lg border border-dashed border-indigo-400/50 bg-indigo-500/5 px-2.5 py-1.5">
          <span className="meta text-indigo-500 dark:text-indigo-400">
            ⏳ {mode} · waiting for pi · {fmtTime(item.ts)}
          </span>
          <p className="msg mt-0.5 line-clamp-3 text-zinc-600 dark:text-zinc-400">{t}</p>
        </div>
      );
    }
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
}

function MessageItem({ item }: { item: TranscriptItem }) {
  const isUser = item.role === "user";
  const thinking = (item.blocks ?? []).filter((b) => b.type === "thinking");
  const text = transcriptText(item);
  const streaming = !item.finalized;

  return (
    <article
      className={cx(
        "rounded-lg border px-2.5 py-2",
        isUser
          ? "border-indigo-500/30 bg-indigo-500/5"
          : "border-zinc-200 bg-white dark:border-zinc-800 dark:bg-zinc-900/70",
      )}
    >
      <header className="mb-1 flex flex-wrap items-center gap-1.5">
        <span className={cx("text-[11px] font-semibold", isUser ? "text-indigo-600 dark:text-indigo-400" : "text-zinc-600 dark:text-zinc-300")}>
          {isUser ? "you" : "pi"}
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
          summary={<span className="meta">thinking ({thinking.reduce((n, b) => n + b.text.length, 0)} chars)</span>}
        >
          {thinking.map((b, i) => (
            <pre key={i} className="mono max-h-80 overflow-auto whitespace-pre-wrap text-[12px] text-zinc-500 dark:text-zinc-400">
              {b.text}
            </pre>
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

function ToolItem({ item }: { item: TranscriptItem }) {
  const updates = item.updates ?? [];
  return (
    <div
      className={cx(
        "rounded-lg border px-2.5 py-1.5",
        item.isError
          ? "border-red-500/40 bg-red-500/5"
          : "border-zinc-200 bg-zinc-50 dark:border-zinc-800 dark:bg-zinc-900/50",
      )}
    >
      <Collapsible
        defaultOpen={true}
        summary={
          <span className="flex min-w-0 items-center gap-1.5">
            <span className="mono text-[11px] font-semibold text-sky-700 dark:text-sky-400">
              {item.name ?? "tool"}
            </span>
            <Badge tone={item.toolDone ? (item.isError ? "red" : "green") : "amber"}>
              {item.toolDone ? (item.isError ? "error" : "done") : "running"}
            </Badge>
            <span className="meta truncate">{item.toolCallId?.slice(0, 10)}</span>
            <span className="meta ml-auto">{fmtTime(item.ts)}</span>
          </span>
        }
      >
        {item.args ? (
          <>
            <div className="meta">args</div>
            <pre className="mono max-h-52 overflow-auto rounded bg-zinc-100 p-1.5 text-[11px] whitespace-pre-wrap dark:bg-zinc-800/70">
              {item.args}
            </pre>
          </>
        ) : null}
        {updates.length > 0 ? (
          <>
            <div className="meta mt-1.5">output ({updates.length} updates)</div>
            <pre className="mono max-h-52 overflow-auto rounded bg-zinc-100 p-1.5 text-[11px] whitespace-pre-wrap dark:bg-zinc-800/70">
              {updates.join("\n")}
            </pre>
          </>
        ) : null}
        {item.output ? (
          <>
            <div className="meta mt-1.5">result</div>
            <pre className="mono max-h-72 overflow-auto rounded bg-zinc-100 p-1.5 text-[11px] whitespace-pre-wrap dark:bg-zinc-800/70">
              {item.output}
            </pre>
          </>
        ) : null}
      </Collapsible>
    </div>
  );
}
