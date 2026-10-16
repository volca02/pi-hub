/**
 * /hub-doctor - read-only diagnostics (spec 7.1).
 *
 * Default mode prints the cached snapshot. --probe performs a bounded async
 * check (GET {endpoint}/api/v1/healthz + a WebSocket auth attempt, 5s
 * timeout) and NEVER mutates worker/session state. --json prints secret-free
 * JSON.
 */

import type { LoadedConfig } from "./config.ts";
import { redactId } from "./config.ts";
import type { Lifecycle } from "./lifecycle.ts";
import { endpointToWsUrl, isInsecureEndpoint } from "./config.ts";

export interface ProbeResult {
  http_ok: boolean;
  http_error?: string;
  ws_ok: boolean;
  ws_error?: string;
  ms: number;
}

export interface DoctorOptions {
  probe?: boolean;
  verbose?: boolean;
  json?: boolean;
}

function fmtAge(ms: number | null | undefined, now: number): string {
  if (ms === null || ms === undefined) return "never";
  const d = Math.max(0, Math.floor((now - ms) / 1000));
  if (d < 60) return `${d}s ago`;
  if (d < 3600) return `${Math.floor(d / 60)}m ${d % 60}s ago`;
  return `${Math.floor(d / 3600)}h ${Math.floor((d % 3600) / 60)}m ago`;
}

function fmtKiB(bytes: number): string {
  return `${Math.round(bytes / 1024)} KiB`;
}

/** Build a secret-free JSON report object. */
export function doctorReport(lc: Lifecycle, opts: DoctorOptions, probe?: ProbeResult): Record<string, unknown> {
  const snap = lc.doctorSnapshot();
  const cfg = lc.config;
  const status = lc.status.snapshot();
  const out: Record<string, unknown> = {
    extension_version: snap.extension_version,
    pi_version: snap.pi_version,
    configuration: cfg?.usable ? "valid" : cfg?.configError || cfg?.credentialsError ? "invalid" : "missing",
    endpoint: cfg?.config?.endpoint ?? null,
    endpoint_insecure: Boolean(cfg?.config?.endpoint && cfg.config.allow_insecure && isInsecureEndpoint(cfg.config.endpoint)),
    credentials: cfg?.credentials ? "present (redacted)" : "missing",
    installation: cfg?.config?.installation_id ? redactId(cfg.config.installation_id) : null,
    runtime: redactId(lc.runtimeId),
    session: snap.session
      ? { native_id: redactId(String((snap.session as { native_id?: string }).native_id)), name: (snap.session as { name?: string }).name ?? null }
      : null,
    state: status.state,
    pending: status.pending,
    connected_since: fmtAge(lc.connectedSince, Date.now()),
    last_unacked_sent: lc.lastUnackedSent,
    outbox: snap.outbox,
    send_buffer: snap.send_buffer,
    dropped_deltas: (snap.outbox as { dropped_intermediate?: number }).dropped_intermediate ?? 0,
    history_gaps: (snap.outbox as { resync_count?: number }).resync_count ?? 0,
    remote_queue: {
      received: lc.counters.commands_received,
      accepted: lc.counters.commands_accepted,
      rejected: lc.counters.commands_rejected,
    },
    last_error: lc.lastError,
  };
  if (opts.verbose) {
    out["detail"] = snap;
  }
  if (probe) out["probe"] = probe;
  return out;
}

/** Plain-text report (spec 7.1 example layout, condensed). */
export function doctorText(lc: Lifecycle, opts: DoctorOptions, probe?: ProbeResult): string {
  const r = doctorReport(lc, opts, probe);
  const o = r.outbox as Record<string, unknown>;
  const lines = [
    "Pi Hub diagnostics",
    "----------------------------------------------",
    `Extension        ${r.extension_version} (pi ${r.pi_version})`,
    `Configuration    ${r.configuration}`,
    `Endpoint         ${r.endpoint ?? "-"}${r.endpoint_insecure ? " [INSECURE http]" : ""}`,
    `Credentials      ${r.credentials}`,
    `Installation     ${r.installation ?? "-"}`,
    `Runtime          ${r.runtime}`,
    `Session          ${r.session ? JSON.stringify(r.session) : "-"}`,
    `State            ${r.state} (pending ${r.pending})`,
    `Connected        ${r.connected_since}`,
    `Last ack         seq ${r.last_ack_seq}`,
    `Outbox           ${o.records ?? 0} events / ${fmtKiB(Number(o.bytes ?? 0))}`,
    `Dropped deltas   ${r.dropped_deltas}`,
    `History gaps     ${r.history_gaps}`,
    `Remote queue     ${JSON.stringify(r.remote_queue)}`,
    `Last error       ${r.last_error ?? "none"}`,
  ];
  if (probe) {
    lines.push(
      `Probe HTTP       ${probe.http_ok ? "ok" : "FAIL"} ${probe.http_error ?? ""} (${probe.ms}ms)`,
      `Probe WS auth    ${probe.ws_ok ? "accepted" : "FAIL"} ${probe.ws_error ?? ""}`,
    );
  }
  if (opts.verbose && r.detail) lines.push(`Detail           ${JSON.stringify(r.detail)}`);
  lines.push("----------------------------------------------");
  return lines.join("\n");
}

/**
 * Bounded read-only probe. Never touches the worker: uses its own fetch and
 * one short-lived WebSocket. 5s timeout per step.
 */
export async function runProbe(cfg: LoadedConfig, timeoutMs = 5000): Promise<ProbeResult> {
  const started = Date.now();
  const res: ProbeResult = { http_ok: false, ws_ok: false, ms: 0 };
  if (!cfg.config?.endpoint || !cfg.credentials) {
    res.http_error = "not configured";
    res.ws_error = "not configured";
    res.ms = Date.now() - started;
    return res;
  }
  // 1. HTTP health
  try {
    const url = new URL(cfg.config.endpoint);
    const base = url.pathname === "/" ? "" : url.pathname.replace(/\/+$/, "");
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const resp = await fetch(`${url.origin}${base}/api/v1/healthz`, { signal: ctrl.signal });
      res.http_ok = resp.status === 200;
      if (!res.http_ok) res.http_error = `HTTP ${resp.status}`;
    } finally {
      clearTimeout(t);
    }
  } catch (e) {
    res.http_error = (e as Error).message;
  }
  // 2. WS auth attempt (open + expect close != 4401/4403, or open success)
  try {
    const WS = (globalThis as { WebSocket?: any }).WebSocket;
    if (typeof WS !== "function") {
      res.ws_error = "no WebSocket implementation";
    } else {
      const wsUrl = endpointToWsUrl(cfg.config.endpoint);
      const ws = new WS(wsUrl, { headers: { Authorization: `Bearer ${cfg.credentials.token}` } });
      res.ws_ok = await new Promise<boolean>((resolve) => {
        let done = false;
        const finish = (v: boolean, err?: string) => {
          if (done) return;
          done = true;
          if (err) res.ws_error = err;
          try {
            ws.close();
          } catch {
            /* ignore */
          }
          resolve(v);
        };
        const timer = setTimeout(() => finish(false, "timeout"), timeoutMs);
        (timer as unknown as { unref?: () => void }).unref?.();
        ws.addEventListener?.("open", () => {
          clearTimeout(timer);
          finish(true);
        });
        ws.addEventListener?.("close", (ev: { code?: number }) => {
          clearTimeout(timer);
          const code = Number(ev?.code) || 0;
          if (code === 4401 || code === 4403) finish(false, `auth rejected (close ${code})`);
          else finish(false, `closed (${code})`);
        });
        ws.addEventListener?.("error", () => {
          clearTimeout(timer);
          finish(false, "websocket error");
        });
      });
    }
  } catch (e) {
    res.ws_error = (e as Error).message;
  }
  res.ms = Date.now() - started;
  return res;
}
