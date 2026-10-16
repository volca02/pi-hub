import { useState } from "react";
import { api, errMsg } from "../lib/api";
import { fmtBytes, relTime } from "../lib/util";
import type { Command, Installation, SessionSummary } from "../types";
import { Badge, Button, Dot, Spinner, cx } from "./ui";

const OPEN: Record<string, boolean> = {
  pending: true,
  dispatched: true,
  acknowledged: true,
  executing: true,
  unknown: true,
};

export default function ContextPanel({
  session,
  installation,
  commands,
  busy,
  onChanged,
  className,
}: {
  session: SessionSummary;
  installation: Installation | null;
  commands: Command[];
  busy: boolean;
  onChanged: () => void;
  className?: string;
}) {
  const [busyOp, setBusyOp] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const runtimes = installation?.runtimes ?? [];
  const live = runtimes.filter((r) => r.connected);
  const shown = commands.filter((c) => OPEN[c.status] ?? false);
  const used = session.context_used ?? 0;
  const max = session.context_max ?? 0;
  const pct = max > 0 ? Math.min(100, Math.round((used / max) * 100)) : 0;

  async function act(id: string, what: "cancel" | "front") {
    setBusyOp(id);
    setError(null);
    try {
      if (what === "cancel") {
        await api.post(`/commands/${encodeURIComponent(id)}/cancel`);
      } else {
        await api.post(`/commands/${encodeURIComponent(id)}/move`, { position: 0 });
      }
      onChanged();
    } catch (e) {
      setError(errMsg(e));
    } finally {
      setBusyOp(null);
    }
  }

  async function toggleArchive() {
    setBusyOp("archive");
    setError(null);
    try {
      await api.post(`/sessions/${encodeURIComponent(session.id)}/archive`, {
        archived: !session.archived,
      });
      onChanged();
    } catch (e) {
      setError(errMsg(e));
    } finally {
      setBusyOp(null);
    }
  }

  return (
    <aside className={cx("flex min-h-0 w-full flex-col overflow-y-auto bg-zinc-50 dark:bg-zinc-900/60", className)}>
      <Section title="Runtime health">
        {runtimes.length === 0 ? (
          <p className="meta">No runtime has connected to this installation.</p>
        ) : (
          <ul className="space-y-1.5">
            {runtimes.map((r) => (
              <li key={r.runtime_id} className="rounded border border-zinc-200 bg-white px-2 py-1.5 dark:border-zinc-800 dark:bg-zinc-900">
                <div className="flex items-center gap-1.5">
                  <Dot live={r.connected} />
                  <span className="mono truncate text-[11px]">{r.runtime_id}</span>
                  <span className="meta ml-auto">{r.connected ? "live" : "down"}</span>
                </div>
                <dl className="mono mt-1 grid grid-cols-[auto_1fr] gap-x-2 text-[10px] text-zinc-500">
                  <dt>epoch</dt>
                  <dd className="text-right">{r.epoch}</dd>
                  <dt>heartbeat</dt>
                  <dd className="text-right">{relTime(r.last_heartbeat_at)}</dd>
                  <dt>ext / pi</dt>
                  <dd className="text-right">
                    {r.extension_version ?? "?"} / {r.pi_version ?? "?"}
                  </dd>
                </dl>
                <div className="mt-1 flex flex-wrap gap-1">
                  {(r.capabilities ?? []).map((c) => (
                    <Badge key={c} tone="sky">
                      {c}
                    </Badge>
                  ))}
                  {(r.capabilities ?? []).length === 0 ? (
                    <Badge tone="zinc">no capabilities</Badge>
                  ) : null}
                  {r.gap ? <Badge tone="amber">history gap</Badge> : null}
                </div>
              </li>
            ))}
          </ul>
        )}
        <p className="meta mt-1.5">
          {live.length}/{runtimes.length} runtimes connected{busy ? " · agent busy" : ""}
        </p>
      </Section>

      <Section title="Context usage">
        {max > 0 ? (
          <>
            <div
              className="h-2 w-full overflow-hidden rounded-full bg-zinc-200 dark:bg-zinc-800"
              role="progressbar"
              aria-valuenow={pct}
              aria-valuemin={0}
              aria-valuemax={100}
            >
              <div
                className={cx(
                  "h-full rounded-full",
                  pct > 85 ? "bg-red-500" : pct > 65 ? "bg-amber-500" : "bg-emerald-500",
                )}
                style={{ width: `${pct}%` }}
              />
            </div>
            <p className="meta mt-1">
              {fmtBytes(used)} / {fmtBytes(max)} ({pct}%)
            </p>
          </>
        ) : (
          <p className="meta">Not reported by this runtime.</p>
        )}
      </Section>

      <Section title={`Queue (${shown.length})`}>
        {error ? <p className="mb-1 text-xs text-red-500">{error}</p> : null}
        {shown.length === 0 ? (
          <p className="meta">Nothing pending.</p>
        ) : (
          <ul className="space-y-1.5">
            {shown.map((c, idx) => (
              <li key={c.id} className="rounded border border-zinc-200 bg-white px-2 py-1.5 dark:border-zinc-800 dark:bg-zinc-900">
                <div className="flex items-center gap-1.5">
                  <span className="mono text-[10px] text-zinc-500">#{idx + 1}</span>
                  <Badge tone={c.status === "executing" ? "amber" : "indigo"}>{c.status}</Badge>
                  <Badge>{c.kind}</Badge>
                  <span className="meta ml-auto">{relTime(c.created_at)}</span>
                </div>
                {typeof c.payload?.text === "string" ? (
                  <p className="mt-1 line-clamp-3 text-[12px] whitespace-pre-wrap">{String(c.payload.text)}</p>
                ) : null}
                {c.error ? <p className="mt-1 text-[11px] text-red-500">{c.error}</p> : null}
                <div className="mt-1 flex gap-1.5">
                  <Button
                    size="sm"
                    disabled={busyOp === c.id || c.status !== "pending"}
                    tooltip={c.status === "pending" ? "Move to front of queue" : "Only pending commands can be reordered"}
                    onClick={() => void act(c.id, "front")}
                  >
                    Front
                  </Button>
                  <Button
                    size="sm"
                    variant="danger"
                    disabled={busyOp === c.id || (c.status !== "pending" && c.status !== "dispatched")}
                    tooltip="Cancel this command"
                    onClick={() => void act(c.id, "cancel")}
                  >
                    {busyOp === c.id ? <Spinner /> : null} Cancel
                  </Button>
                </div>
              </li>
            ))}
          </ul>
        )}
      </Section>

      <Section title="Session">
        <Button size="sm" disabled={busyOp === "archive"} onClick={() => void toggleArchive()}>
          {busyOp === "archive" ? <Spinner /> : null}
          {session.archived ? "Unarchive session" : "Archive session"}
        </Button>
        <p className="meta mt-1.5">
          id <span className="mono">{session.id}</span>
        </p>
        <p className="meta">
          native <span className="mono">{session.native_id || "—"}</span>
        </p>
        <p className="meta">updated {relTime(session.updated_at)}</p>
        {session.gap ? (
          <p className="mt-1 text-[11px] text-amber-600 dark:text-amber-400">
            History gap recorded: transcript is not authoritative.
          </p>
        ) : null}
      </Section>
    </aside>
  );
}

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section className="border-b border-zinc-200 px-3 py-2.5 dark:border-zinc-800">
      <h2 className="mono mb-1.5 text-[11px] font-semibold tracking-wide text-zinc-500 uppercase">
        {title}
      </h2>
      {children}
    </section>
  );
}
