import { useMemo, useState } from "react";
import { useAttention } from "../lib/attention";
import type { Installation, Runtime, SessionSummary } from "../types";
import { Badge, Button, Dot, Input, SessionStateGlyph, cx } from "./ui";
import { api, errMsg } from "../lib/api";
import { relTime, sessionLabel } from "../lib/util";

// Runtimes quit all the time (pi windows close). Keep a row visible for a
// while after the last heartbeat instead of blinking it away instantly.
const RECENT_MS = 30 * 60_000;
const recentlySeen = (iso?: string | null) => !!iso && Date.now() - Date.parse(iso) < RECENT_MS;

function StateChip({ session }: { session: SessionSummary }) {
  // three honest states, no text: working / connected-idle / disconnected.
  // (a session whose runtime is gone is offline even if marked active)
  return (
    <SessionStateGlyph busy={session.busy === true} online={session.state === "active"} />
  );
}

const ICON_BTN =
  "mono h-5 w-5 rounded border border-zinc-300 bg-zinc-50/95 text-[11px] leading-none " +
  "text-zinc-600 shadow-sm hover:bg-zinc-200 disabled:opacity-40 " +
  "dark:border-zinc-700 dark:bg-zinc-900/95 dark:text-zinc-300 dark:hover:bg-zinc-800";

/**
 * Hover actions per session row.
 * Reload asks the agent for a full snapshot (needs the session to be the one
 * pi has open). Erase archives the row: it leaves the list and reappears on
 * its own as soon as the agent reports new activity for that session - the
 * transcript is never deleted.
 */
function RowActions({ session, onDone }: { session: SessionSummary; onDone: () => void }) {
  const [busy, setBusy] = useState<"" | "resync" | "erase">("");
  const [err, setErr] = useState("");

  const run = async (what: "resync" | "erase", fn: () => Promise<unknown>) => {
    setBusy(what);
    setErr("");
    try {
      await fn();
    } catch (e) {
      setErr(errMsg(e));
      window.setTimeout(() => setErr(""), 5000);
    }
    setBusy("");
    onDone();
  };

  const resyncTitle = !session.active
    ? "Session is not live on a connected agent"
    : "Reload transcript: ask the agent for a full snapshot";

  return (
    <span className="absolute right-1 top-1 z-10 hidden items-center gap-1 group-hover:flex group-focus-within:flex">
      {err ? (
        <span
          className="mono max-w-[9rem] truncate rounded bg-red-500/10 px-1 text-[10px] text-red-600 dark:text-red-400"
          title={err}
        >
          {err}
        </span>
      ) : null}
      <button
        type="button"
        title={resyncTitle}
        disabled={busy !== "" || !session.active}
        onClick={(e) => {
          e.stopPropagation();
          void run("resync", () => api.post(`/sessions/${encodeURIComponent(session.id)}/resync`));
        }}
        className={cx(ICON_BTN, busy === "resync" && "animate-spin")}
      >
        ⟳
      </button>
      <button
        type="button"
        title="Erase from list (cancels queued commands; returns when the session gets active again)"
        disabled={busy !== ""}
        onClick={(e) => {
          e.stopPropagation();
          void run("erase", () =>
            api.post(`/sessions/${encodeURIComponent(session.id)}/archive`, { archived: true }),
          );
        }}
        className={cx(ICON_BTN, busy === "erase" && "opacity-40")}
      >
        ⌫
      </button>
    </span>
  );
}

export default function Sidebar({
  sessions,
  installations,
  selectedId,
  onSelect,
  onRefresh,
  onClose,
  className,
}: {
  sessions: SessionSummary[];
  installations: Installation[];
  selectedId: string | null;
  onSelect: (id: string) => void;
  onRefresh: () => void;
  onClose?: () => void;
  className?: string;
}) {
  const attention = useAttention();
  const [q, setQ] = useState("");

  const needle = q.trim().toLowerCase();
  const match = (s: SessionSummary) =>
    !needle ||
    (s.name ?? "").toLowerCase().includes(needle) ||
    sessionLabel(s).toLowerCase().includes(needle) ||
    (s.cwd ?? "").toLowerCase().includes(needle) ||
    (s.machine_name ?? "").toLowerCase().includes(needle) ||
    (s.model ?? "").toLowerCase().includes(needle);

  // Sessions are the primary list; machines are thin section headers over
  // them. Installation/runtime plumbing is collapsed behind a details line -
  // it exists for debugging, not for navigation.
  const groups = useMemo(() => {
    type G = {
      machine: string;
      sessions: SessionSummary[];
      insts: Installation[];
      /* parents first, each followed by its subagent children (↳ rows) */
      ordered: Array<{ s: SessionSummary; sub: boolean }>;
    };
    const map = new Map<string, G>();
    const g = (machine: string): G => {
      let e = map.get(machine);
      if (!e) {
        e = { machine, sessions: [], insts: [], ordered: [] };
        map.set(machine, e);
      }
      return e;
    };
    for (const i of installations) g(i.machine_name || "unknown").insts.push(i);
    for (const s of sessions) {
      if (match(s)) g(s.machine_name || "unknown").sessions.push(s);
    }
    const out: Array<G & { live: boolean; runtimes: Runtime[] }> = [];
    for (const e of map.values()) {
      const runtimes = e.insts
        .flatMap((i) => i.runtimes ?? [])
        .filter((r) => r.connected || recentlySeen(r.last_heartbeat_at));
      if (e.sessions.length === 0 && runtimes.length === 0) continue;
      // Stable order: active first, then by readable label. Sorting by
      // recency made rows leap around on every streamed event.
      e.sessions.sort(
        (a, b) => Number(b.active) - Number(a.active) || sessionLabel(a).localeCompare(sessionLabel(b)),
      );
      // Subagent children hang under their parent instead of floating as
      // separate top-level rows. Orphans (parent filtered out or unseen)
      // render normally - a dropped link must never drop the session.
      const ids = new Set(e.sessions.map((x) => x.id));
      const kids = new Map<string, SessionSummary[]>();
      const tops: SessionSummary[] = [];
      for (const x of e.sessions) {
        const p = x.parent_session_id && ids.has(x.parent_session_id) ? x.parent_session_id : null;
        if (p) {
          const arr = kids.get(p);
          if (arr) arr.push(x);
          else kids.set(p, [x]);
        } else tops.push(x);
      }
      const ordered: Array<{ s: SessionSummary; sub: boolean }> = [];
      for (const t of tops) {
        ordered.push({ s: t, sub: false });
        for (const c of (kids.get(t.id) ?? []).sort((a, b) => b.updated_at.localeCompare(a.updated_at))) {
          ordered.push({ s: c, sub: true });
        }
      }
      out.push({ ...e, ordered, live: runtimes.some((r) => r.connected), runtimes });
    }
    out.sort((a, b) => a.machine.localeCompare(b.machine));
    return out;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessions, installations, needle]);

  return (
    <div className={cx("flex min-h-0 flex-col bg-zinc-50 dark:bg-zinc-900/60", className)}>
      <div className="flex items-center gap-1 border-b border-zinc-200 p-2 dark:border-zinc-800">
        <Input
          className="min-w-0 flex-1"
          placeholder="Search sessions, machines, paths…  ( / )"
          id="session-search"
          value={q}
          onChange={(e) => setQ(e.target.value)}
        />
        {onClose ? (
          <Button
            className="lg:hidden"
            size="sm"
            variant="ghost"
            onClick={onClose}
            tooltip="Close"
            aria-label="Close"
          >
            ✕
          </Button>
        ) : null}
      </div>
      <nav className="min-h-0 flex-1 overflow-y-auto px-1.5 py-2">
        {groups.length === 0 ? (
          <p className="px-2 py-3 text-xs text-zinc-500">
            {installations.length === 0
              ? "No installations yet — create a token to connect a Pi machine."
              : "No sessions match."}
          </p>
        ) : null}

        {groups.map((grp) => (
          <section key={grp.machine} className="mb-3">
            <header className="flex items-center gap-1.5 px-1.5 py-1">
              <Dot live={grp.live} />
              <span className="mono truncate text-[11px] font-semibold tracking-wide uppercase">
                {grp.machine}
              </span>
              {grp.runtimes.length > 0 ? (
                <details className="ml-auto">
                  <summary className="meta cursor-pointer select-none list-none">
                    {grp.runtimes.length}rt{grp.runtimes.some((r) => r.gap) ? " ⚠️" : ""}
                  </summary>
                  <div className="mono absolute right-2 z-20 mt-0.5 flex min-w-[14rem] flex-col gap-0.5 rounded-md border border-zinc-300 bg-zinc-100 p-1.5 text-[10px] shadow-lg dark:border-zinc-700 dark:bg-zinc-900">
                    {grp.runtimes.map((r) => (
                      <span key={r.runtime_id} className="inline-flex items-center gap-1">
                        <Dot live={r.connected} />
                        <span className="truncate">
                          {r.runtime_id.slice(0, 8)} · pi {r.pi_version ?? "?"} ·{" "}
                          {relTime(r.last_heartbeat_at)}
                        </span>
                        {r.gap ? <span title="history gap">⚠️</span> : null}
                      </span>
                    ))}
                    {grp.insts.some((i) => i.revoked_at) ? <span>token revoked</span> : null}
                  </div>
                </details>
              ) : (
                <span className="meta ml-auto">{grp.sessions.length}</span>
              )}
            </header>

            {grp.sessions.length === 0 ? (
              <div className="meta px-1.5">connected, no sessions</div>
            ) : null}

            {grp.ordered.map(({ s, sub }) => (
              <div key={s.id} className={cx("group relative", sub && "ml-3")}>
                <RowActions session={s} onDone={onRefresh} />
                <button
                  onClick={() => onSelect(s.id)}
                  aria-current={selectedId === s.id}
                  title={s.cwd ?? s.native_id}
                  className={cx(
                    "block w-full rounded-md px-1.5 py-1 text-left",
                    selectedId === s.id
                      ? "bg-indigo-500/10 ring-1 ring-indigo-500/40 ring-inset"
                      : "hover:bg-zinc-200/60 dark:hover:bg-zinc-800/70",
                  )}
                >
                  <span className="flex items-center gap-1.5">
                    {sub ? (
                      <span className="mono shrink-0 text-[10px] text-violet-500/80" title="subagent session">
                        {"\u21B3"}
                      </span>
                    ) : null}
                    {attention.unread.has(s.id) && selectedId !== s.id ? (
                      <span
                        className="size-1.5 shrink-0 rounded-full bg-violet-500"
                        title="finished while you were away"
                      />
                    ) : null}
                    <span className="truncate text-[13px]">{sessionLabel(s)}</span>
                    {s.gap ? (
                      <span title="history incomplete" className="text-amber-500">
                        ⚠️
                      </span>
                    ) : null}
                    {s.archived ? <Badge tone="zinc">archived</Badge> : null}
                  </span>
                  <span className="mt-0.5 flex flex-wrap items-center gap-1">
                    <StateChip session={s} />
                    {s.pending_commands > 0 ? (
                      <Badge tone="indigo">{s.pending_commands} queued</Badge>
                    ) : null}
                    <span className="meta truncate">{s.model || "—"}</span>
                  </span>
                </button>
              </div>
            ))}
          </section>
        ))}
      </nav>
    </div>
  );
}
