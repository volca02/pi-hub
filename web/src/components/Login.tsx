import { useState } from "react";
import { ApiError, api, errMsg } from "../lib/api";
import { Button, Dialog, Input, Spinner } from "./ui";

/**
 * First-run bootstrap + login.
 * Attempts POST /api/v1/init; when the server answers 409 already_initialized
 * we switch to the login form automatically.
 */
export default function Login({
  onDone,
  firstRun,
}: {
  onDone: () => void;
  firstRun: boolean;
}) {
  const [mode, setMode] = useState<"init" | "login">(firstRun ? "init" : "login");
  const [identifier, setIdentifier] = useState("");
  const [username, setUsername] = useState("");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [info, setInfo] = useState<string | null>(null);

  async function bootstrap() {
    setBusy(true);
    setError(null);
    try {
      await api.init({ username, email, password });
      await api.login({ identifier: username, password });
      onDone();
    } catch (e) {
      // 409 already_initialized → swap to the login form with an explanation.
      const code = e instanceof ApiError ? e.code : errMsg(e);
      if (code === "already_initialized") {
        setMode("login");
        setError(null);
        setInfo("An administrator account already exists — sign in below. Ask an admin to create additional users on the Admin page.");
      } else {
        setError(errMsg(e));
      }
    } finally {
      setBusy(false);
    }
  }

  async function login() {
    setBusy(true);
    setError(null);
    try {
      await api.login({ identifier, password });
      onDone();
    } catch (e) {
      setError(errMsg(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog
      open
      wide
      onClose={() => undefined}
      title={<span className="mono">pi-hub</span>}
      footer={
        mode === "init" ? (
          <Button variant="primary" disabled={busy || !username || !email || !password} onClick={bootstrap}>
            {busy ? <Spinner /> : null} Create admin account
          </Button>
        ) : (
          <Button variant="primary" disabled={busy || !identifier || !password} onClick={login}>
            {busy ? <Spinner /> : null} Sign in
          </Button>
        )
      }
    >
      <p className="text-sm text-zinc-500 dark:text-zinc-400">
        Self-hosted control plane for Pi coding agents.
      </p>

      {mode === "init" ? (
        <>
          <p className="text-sm">No accounts exist yet — create the first (admin) account.</p>          <Input label="Username" value={username} onChange={(e) => setUsername(e.target.value)} />
          <Input label="Email" type="email" value={email} onChange={(e) => setEmail(e.target.value)} />
          <Input
            label="Password"
            type="password"
            hint="at least 10 characters"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
          />
          <div className="flex items-center justify-between">
            <button className="text-xs underline" onClick={() => setMode("login")}>
              Account already exists? Sign in
            </button>
            <Button size="sm" onClick={bootstrap} tooltip="Retry bootstrap">
              Retry /init
            </Button>
          </div>
        </>
      ) : (
        <>
          <Input
            label="Username or email"
            autoFocus
            value={identifier}
            onChange={(e) => setIdentifier(e.target.value)}
            onKeyDown={(e) => e.key === "Enter" && login()}
          />
          <Input
            label="Password"
            type="password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            onKeyDown={(e) => e.key === "Enter" && login()}
          />
          {firstRun && (
            <button className="text-xs underline" onClick={() => setMode("init")}>
              First run: create admin account
            </button>
          )}
        </>
      )}

      {info && !error ? (
        <p className="rounded bg-sky-500/10 px-2 py-1.5 text-xs text-sky-700 dark:text-sky-300">{info}</p>
      ) : null}

      {error ? (
        <p role="alert" className="rounded bg-red-500/10 px-2 py-1.5 text-xs text-red-600 dark:text-red-400">
          {error}
        </p>
      ) : null}
    </Dialog>
  );
}
