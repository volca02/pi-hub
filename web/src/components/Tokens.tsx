import { useEffect, useMemo, useState } from "react";
import { api, errMsg } from "../lib/api";
import { relTime } from "../lib/util";
import type { Installation, TokenRecord } from "../types";
import { Badge, Button, CopyButton, Dialog, Dot, Input, Spinner } from "./ui";

interface TokenList {
  tokens: TokenRecord[];
}

export default function Tokens() {
  const [tokens, setTokens] = useState<TokenRecord[]>([]);
  const [installations, setInstallations] = useState<Installation[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [version, setVersion] = useState<string>("");

  /* plaintext token lives in component state only — never persisted */
  const [created, setCreated] = useState<string | null>(null);
  const [dialog, setDialog] = useState(false);
  const [label, setLabel] = useState("");
  const [saving, setSaving] = useState(false);

  const load = async () => {
    setLoading(true);
    setError(null);
    try {
      const [t, i] = await Promise.all([
        api.get<TokenList>("/tokens"),
        api.get<{ installations: Installation[] }>("/installations"),
      ]);
      setTokens(Array.isArray(t?.tokens) ? t.tokens : []);
      setInstallations(Array.isArray(i?.installations) ? i.installations : []);
    } catch (e) {
      setError(errMsg(e));
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void load();
    api
      .version()
      .then((v) => setVersion(v?.version ?? ""))
      .catch(() => setVersion(""));
  }, []);

  async function create() {
    setSaving(true);
    setError(null);
    try {
      const res = await api.post<{ record: TokenRecord; token: string }>("/tokens", { label });
      setCreated(res.token);
      setDialog(false);
      setLabel("");
      await load();
    } catch (e) {
      setError(errMsg(e));
    } finally {
      setSaving(false);
    }
  }

  async function revokeToken(id: string) {
    try {
      await api.post(`/tokens/${encodeURIComponent(id)}/revoke`);
      await load();
    } catch (e) {
      setError(errMsg(e));
    }
  }

  async function revokeInstallation(id: string) {
    try {
      const res = await api.post<{ installations: Installation[] }>(
        `/installations/${encodeURIComponent(id)}/revoke`,
      );
      if (Array.isArray(res?.installations)) setInstallations(res.installations);
      else await load();
    } catch (e) {
      setError(errMsg(e));
    }
  }

  const endpoint = `${location.origin}/api/v1/agent/ws`;
  const isHttp = location.protocol === "http:";
  const isLocal = ["localhost", "127.0.0.1", "[::1]"].includes(location.hostname);
  const recipe = useMemo(
    () =>
      [
        `# Install the Pi Hub extension on the machine that runs Pi`,
        `# Hub version: ${version || "unknown"}   Hub endpoint: ${location.origin}`,
        ``,
        `curl -fsSLo /tmp/pi-hub-install.sh ${location.origin}/api/v1/install.sh`,
        `# inspect the script before running it, then:`,
        `sh /tmp/pi-hub-install.sh --endpoint ${location.origin}${isHttp && !isLocal ? " --insecure" : ""}`,
        `# the token is read from a hidden prompt or stdin, never an argument`,
        `# alternative: copy extension/src into ~/.pi/agent/extensions/pi-hub and run /hub-setup in pi`,
      ].join("\n"),
    [version, endpoint, isHttp, isLocal],
  );

  return (
    <div className="mx-auto w-full max-w-5xl space-y-6 overflow-y-auto p-4">
      <header className="flex flex-wrap items-center gap-2">
        <h1 className="text-base font-semibold">Installation tokens</h1>
        <Button variant="primary" size="sm" onClick={() => setDialog(true)}>
          New token
        </Button>
        <Button size="sm" onClick={() => void load()} disabled={loading}>
          {loading ? <Spinner /> : null} Refresh
        </Button>
      </header>

      {error ? <p className="text-xs text-red-500">{error}</p> : null}

      {created ? (
        <section className="rounded-lg border border-amber-500/50 bg-amber-500/10 p-3">
          <h2 className="text-sm font-semibold text-amber-700 dark:text-amber-400">
            Copy this token now — it will not be shown again.
          </h2>
          <p className="meta mt-1">
            It is held in memory only and is never written to local storage. Anyone with this token
            can direct Pi on that installation.
          </p>
          <div className="mt-2 flex items-center gap-2">
            <code className="mono flex-1 overflow-x-auto rounded border border-amber-500/40 bg-black/30 p-2 text-[11px] select-all">
              {created}
            </code>
            <CopyButton text={created} label="Copy token" />
            <Button size="sm" onClick={() => setCreated(null)}>
              Done
            </Button>
          </div>
        </section>
      ) : null}

      <section className="rounded-lg border border-zinc-200 bg-white p-3 dark:border-zinc-800 dark:bg-zinc-900">
        <h2 className="mb-1.5 text-sm font-semibold">Install instructions</h2>
        <p className="meta mb-1.5">Agent endpoint: {endpoint}</p>
        <div className="flex items-start gap-2">
          <pre className="mono flex-1 overflow-x-auto rounded bg-zinc-100 p-2 text-[11px] dark:bg-zinc-800/70">
            {recipe}
          </pre>
          <CopyButton text={recipe} label="Copy" />
        </div>
      </section>

      <section>
        <h2 className="mb-1.5 text-sm font-semibold">Your tokens</h2>
        <div className="overflow-x-auto rounded-lg border border-zinc-200 dark:border-zinc-800">
          <table className="w-full text-left text-[13px]">
            <thead className="bg-zinc-100 text-[11px] uppercase text-zinc-500 dark:bg-zinc-800/70">
              <tr>
                <th className="px-2 py-1.5">Label</th>
                <th className="px-2 py-1.5">Created</th>
                <th className="px-2 py-1.5">Last seen</th>
                <th className="px-2 py-1.5">State</th>
                <th className="px-2 py-1.5" />
              </tr>
            </thead>
            <tbody>
              {tokens.length === 0 ? (
                <tr>
                  <td colSpan={5} className="px-2 py-3 text-xs text-zinc-500">
                    No tokens yet.
                  </td>
                </tr>
              ) : null}
              {tokens.map((t) => {
                const revoked =
                  !!t.revoked_at || (!!t.expires_at && Date.parse(t.expires_at) < Date.now());
                return (
                  <tr key={t.id} className="border-t border-zinc-200 dark:border-zinc-800">
                    <td className="px-2 py-1.5">
                      {t.label || <span className="text-zinc-500">unlabeled</span>}
                      <div className="mono text-[10px] text-zinc-500">{t.id}</div>
                    </td>
                    <td className="px-2 py-1.5">{relTime(t.created_at)}</td>
                    <td className="px-2 py-1.5">{relTime(t.last_seen_at)}</td>
                    <td className="px-2 py-1.5">
                      <Badge tone={revoked ? "red" : "green"}>{revoked ? "revoked" : "active"}</Badge>
                    </td>
                    <td className="px-2 py-1.5 text-right">
                      <Button
                        size="sm"
                        variant="danger"
                        disabled={!!t.revoked_at}
                        tooltip="Revoke this token (kills its live agent connection)"
                        onClick={() => void revokeToken(t.id)}
                      >
                        Revoke
                      </Button>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </section>

      <section>
        <h2 className="mb-1.5 text-sm font-semibold">Installations</h2>
        <div className="space-y-2">
          {installations.length === 0 ? (
            <p className="text-xs text-zinc-500">No installations yet.</p>
          ) : null}
          {installations.map((i) => {
            const runtimes = i.runtimes ?? [];
            return (
              <div
                key={i.id}
                className="rounded-lg border border-zinc-200 bg-white p-2.5 dark:border-zinc-800 dark:bg-zinc-900"
              >
                <div className="flex flex-wrap items-center gap-2">
                  <Dot live={runtimes.some((r) => r.connected)} />
                  <span className="mono text-[13px] font-semibold">{i.machine_name || i.id}</span>
                  {i.revoked_at ? <Badge tone="red">revoked</Badge> : <Badge tone="green">installed</Badge>}
                  <span className="meta ml-auto">last seen {relTime(i.last_seen_at)}</span>
                  <Button
                    size="sm"
                    variant="danger"
                    disabled={!!i.revoked_at}
                    tooltip="Revoke every token for this installation"
                    onClick={() => void revokeInstallation(i.id)}
                  >
                    Revoke installation
                  </Button>
                </div>
                <div className="mono mt-1 grid gap-x-4 gap-y-0.5 text-[10px] text-zinc-500 sm:grid-cols-2">
                  <span>id {i.id}</span>
                  <span>created {relTime(i.created_at)}</span>
                  {runtimes.map((r) => (
                    <span key={r.runtime_id}>
                      {r.runtime_id} · {r.connected ? "live" : "down"} · ext {r.extension_version ?? "?"} ·
                      pi {r.pi_version ?? "?"} · hb {relTime(r.last_heartbeat_at)} ·{" "}
                      caps {(r.capabilities ?? []).join(",") || "—"}
                    </span>
                  ))}
                  {runtimes.length === 0 ? <span>no runtimes connected</span> : null}
                </div>
              </div>
            );
          })}
        </div>
      </section>

      <Dialog
        open={dialog}
        onClose={() => setDialog(false)}
        title="Create installation token"
        footer={
          <>
            <Button onClick={() => setDialog(false)}>Cancel</Button>
            <Button variant="primary" disabled={saving} onClick={() => void create()}>
              {saving ? <Spinner /> : null} Create token
            </Button>
          </>
        }
      >
        <Input
          label="Label"
          autoFocus
          placeholder="workstation laptop"
          value={label}
          onChange={(e) => setLabel(e.target.value)}
          onKeyDown={(e) => e.key === "Enter" && void create()}
        />
        <p className="text-xs text-zinc-500">
          Creates a token plus an installation record. The plaintext token is shown once and stored
          only as a hash on the server.
        </p>
      </Dialog>
    </div>
  );
}
