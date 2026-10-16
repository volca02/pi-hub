import { useMemo, useState } from "react";
import type { Installation, SessionSummary } from "../types";
import { Badge, Button, Dot, Input, cx } from "./ui";
import { api, errMsg } from "../lib/api";
import { relTime } from "../lib/util";

function StateChip({ session }: { session: SessionSummary }) {
  if (session.state === "active") return <Badge tone="green">active</Badge>;
  if (session.state === "inactive") return <Badge tone="zinc">inactive</Badge>;
  if (session.state === "offline") return <Badge tone="amber">offline</Badge>;
  return <Badge>{session.state}</Badge>;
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
  className,
}: {
  sessions: SessionSummary[];
  installations: Installation[];
  selectedId: string | null;
  onSelect: (id: string) => void;
  onRefresh: () => void;
  className?: string;
}) {
  const [q, setQ] = useState("");

  const byInstall = useMemo(() => {
    const map = new Map<string, SessionSummary[]>();
    for (const s of sessions) {
      const list = map.get(s.installation_id) ?? [];
      list.push(s);
      map.set(s.installation_id, list);
    }
    for (const list of map.values()) {
      // Stable order: active first, then by name. Sorting by recency made
      // rows leap around on every streamed event, which is unusable when
      // several sessions run at once. Name and active-state change rarely.
      const label = (s: SessionSummary) => (s.name || s.native_id || s.id).toLowerCase();
      list.sort((a, b) => Number(b.active) - Number(a.active) || label(a).localeCompare(label(b)));
    }
    return map;
  }, [sessions]);

  const needle = q.trim().toLowerCase();
  const match = (s: SessionSummary) =>
    !needle ||
    (s.name ?? "").toLowerCase().includes(needle) ||
    (s.cwd ?? "").toLowerCase().includes(needle) ||
    (s.machine_name ?? "").toLowerCase().includes(needle) ||
    (s.model ?? "").toLowerCase().includes(needle);

  const groups = useMemo(() => {
    const byMachine = new Map<string, Installation[]>();
    for (const i of installations) {
      const key = i.machine_name || i.id;
      const list = byMachine.get(key) ?? [];
      list.push(i);
      byMachine.set(key, list);
    }
    const out: Array<{ machine: string; live: boolean; list: Installation[]; count: number }> = [];
    for (const [machine, list] of byMachine) {
      const live = list.some((i) => (i.runtimes ?? []).some((r) => r.connected));
      const count = list.reduce((n, i) => n + (byInstall.get(i.id) ?? []).filter(match).length, 0);
      if (needle && count === 0) continue;
      out.push({ machine, live, list, count });
    }
    // Purely alphabetical: a live-first order made whole machine groups hop
    // when their last runtime blinked offline/online. The Dot already shows
    // liveness in place.
    out.sort((a, b) => a.machine.localeCompare(b.machine));
    return out;
  }, [installations, byInstall, needle]);

  const orphanSessions = sessions.filter(
    (s) =>
      !installations.some((i) => i.id === s.installation_id) &&
      (!needle || match(s)),
  );

  return (
    <div className={cx("flex min-h-0 flex-col bg-zinc-50 dark:bg-zinc-900/60", className)}>
      <div className="border-b border-zinc-200 p-2 dark:border-zinc-800">
        <Input
          placeholder="Search sessions, machines, paths…  ( / )"
          id="session-search"
          value={q}
          onChange={(e) => setQ(e.target.value)}
        />
      </div>
      <nav className="min-h-0 flex-1 overflow-y-auto px-1.5 py-2">
        {groups.length === 0 && orphanSessions.length === 0 ? (
          <p className="px-2 py-3 text-xs text-zinc-500">
            {installations.length === 0
              ? "No installations yet — create a token to connect a Pi machine."
              : "No sessions match."}
          </p>
        ) : null}

        {groups.map((g) => (
          <section key={g.machine} className="mb-3">
            <header className="flex items-center gap-1.5 px-1.5 py-1">
              <Dot live={g.live} />
              <span className="mono truncate text-[11px] font-semibold tracking-wide uppercase">
                {g.machine}
              </span>
              <span className="meta ml-auto">{g.count}</span>
            </header>

            {g.list.map((inst) => {
              // Connected runtimes plus recently-seen ones (30 min): rows for
              // a laptop's pi processes that quit a moment ago must not blink
              // away; older history stays out of sight but in the DB.
              const RECENT_MS = 30 * 60_000;
              const recentlySeen = (iso?: string | null) =>
                !!iso && Date.now() - Date.parse(iso) < RECENT_MS;
              const runtimes = (inst.runtimes ?? []).filter((r) => r.connected || recentlySeen(r.last_heartbeat_at));
              const sessionsFor = (byInstall.get(inst.id) ?? []).filter(match);
              return (
                <div key={inst.id} className="mb-1">
                  {runtimes.length > 0 ? (
                    <div className="mono flex flex-wrap items-center gap-x-2 px-1.5 py-0.5 text-[10px] text-zinc-500">
                      {runtimes.map((r) => (
                        <span key={r.runtime_id} className="inline-flex items-center gap-1">
                          <Dot live={r.connected} />
                          <span className="truncate">
                            {r.runtime_id.slice(0, 8)} · pi {r.pi_version ?? "?"} ·{" "}
                            {relTime(r.last_heartbeat_at)}
                          </span>
                          {r.gap ? <span title="history gap">⚠️</span> : null}
                        </span>
                      ))}
                    </div>
                  ) : (
                    <div className="meta px-1.5">
                      {inst.revoked_at ? "revoked" : "no runtime connected"} ·{" "}
                      {relTime(inst.last_seen_at)}
                    </div>
                  )}

                  {sessionsFor.map((s) => (
                    <div key={s.id} className="group relative">
                      <RowActions session={s} onDone={onRefresh} />
                    <button
                      onClick={() => onSelect(s.id)}
                      aria-current={selectedId === s.id}
                      className={cx(
                        "block w-full rounded-md px-1.5 py-1 text-left",
                        selectedId === s.id
                          ? "bg-indigo-500/10 ring-1 ring-indigo-500/40 ring-inset"
                          : "hover:bg-zinc-200/60 dark:hover:bg-zinc-800/70",
                      )}
                    >
                      <span className="flex items-center gap-1.5">
                        <span className="truncate text-[13px]">{s.name || s.native_id || s.id}</span>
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
                </div>
              );
            })}
          </section>
        ))}

        {orphanSessions.length > 0 ? (
          <section className="mb-3">
            <header className="px-1.5 py-1">
              <span className="mono text-[11px] font-semibold uppercase">Other sessions</span>
            </header>
            {orphanSessions.map((s) => (
              <div key={s.id} className="group relative">
                <RowActions session={s} onDone={onRefresh} />
                <Button
                  variant="ghost"
                  className="block w-full justify-start"
                  onClick={() => onSelect(s.id)}
                >
                  <span className="truncate">{s.name || s.native_id}</span>
                  <StateChip session={s} />
                </Button>
              </div>
            ))}
          </section>
        ) : null}
      </nav>
    </div>
  );
}
