import { useCallback, useContext, useEffect, useState } from "react";
import { ApiError } from "./lib/api";
import { HubCtx, type Hub } from "./lib/hub";
import { useHubStore } from "./lib/hubstore";
import { navigate, useHashRoute } from "./lib/router";
import { markSeen, observeSessions, useAttention } from "./lib/attention";
import Login from "./components/Login";
import Workspace from "./components/Workspace";
import Tokens from "./components/Tokens";
import Admin from "./components/Admin";
import { Badge, Button, Dot, Spinner, cx } from "./components/ui";
import { useSettings } from "./lib/settings";
import Settings from "./components/Settings";

type Phase = "checking" | "anonymous" | "authed";

export default function App() {
  const [phase, setPhase] = useState<Phase>("checking");
  const [firstRun, setFirstRun] = useState(false);
  const [nonce, setNonce] = useState(0);
  const route = useHashRoute();

  const onUnauthorized = useCallback(() => {
    setPhase((p) => (p === "anonymous" ? p : "anonymous"));
  }, []);

  /* probe: 401 on /me → login; /version.initialized decides bootstrap vs login */
  useEffect(() => {
    if (phase !== "checking") return;
    let alive = true;
    const probe = async () => {
      try {
        const res = await fetch("/api/v1/me", { credentials: "include" });
        if (!alive) return;
        if (res.status === 401) {
          // Only offer account creation when the server truly has no users yet.
          const v: { initialized?: boolean } = await fetch("/api/v1/version", { credentials: "include" })
            .then((r) => (r.ok ? r.json() : {}))
            .catch(() => ({}));
          if (!alive) return;
          setFirstRun(v.initialized === false);
          setPhase("anonymous");
        } else if (res.ok) {
          setPhase("authed");
        } else {
          setPhase("anonymous");
        }
      } catch {
        if (alive) setPhase("anonymous");
      }
    };
    void probe();
    return () => {
      alive = false;
    };
  }, [phase, nonce]);

  const store = useHubStore(onUnauthorized, phase === "authed");

  const unauthorized = useCallback((e: unknown) => {
    if (e instanceof ApiError && e.status === 401) setPhase("anonymous");
  }, []);

  /* Esc closes drawers/dialogs (dialogs handle their own Esc) */
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") window.dispatchEvent(new CustomEvent("pi-hub:esc"));
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  if (phase === "checking" || (phase === "authed" && !store)) {
    return (
      <div className="flex h-full items-center justify-center">
        <p className="meta flex items-center gap-2">
          <Spinner /> connecting to hub…
        </p>
      </div>
    );
  }

  if (phase === "anonymous") {
    return (
      <Login
        firstRun={firstRun}
        onDone={() => {
          setNonce((n) => n + 1);
          setPhase("checking");
        }}
      />
    );
  }

  if (!store) return null;

  const hub: Hub = {
    user: store.user,
    refresh: () => void store.refresh().catch(unauthorized),
    sessions: store.sessions,
    installations: store.installations,
    commands: store.commands,
    wsConnected: store.wsConnected,
    loadCommands: store.loadCommands,
    logout: () => {
      void store.logout().then(() => {
        setPhase("anonymous");
        navigate("/");
      });
    },
  };

  return (
    <HubCtx.Provider value={hub}>
      <Shell route={route} wsConnected={store.wsConnected} />
    </HubCtx.Provider>
  );
}

function Shell({ route, wsConnected }: { route: string[]; wsConnected: boolean }) {
  const hub = useContext(HubCtx);
  // subscribe: clock format and palettes repaint open views instantly
  useSettings();
  const page = route[0] ?? "sessions";

  /* attention: a generation that finished while this client was looking
     elsewhere leaves a dot until the session is opened again */
  const attention = useAttention();
  const watchingSid = page === "sessions" || page === "" ? route[1] ?? null : null;
  const sessions = hub?.sessions;
  useEffect(() => {
    if (sessions) observeSessions(sessions, { sid: watchingSid, hidden: document.hidden });
  }, [sessions, watchingSid]);
  useEffect(() => {
    if (watchingSid) markSeen(watchingSid);
  }, [watchingSid]);
  useEffect(() => {
    const onVis = () => {
      if (!document.hidden && watchingSid) markSeen(watchingSid);
    };
    document.addEventListener("visibilitychange", onVis);
    return () => document.removeEventListener("visibilitychange", onVis);
  }, [watchingSid]);
  useEffect(() => {
    document.title = attention.count ? `(${attention.count}) pi-hub` : "pi-hub";
  }, [attention.count]);

  const nav = (
    <>
      <NavItem to="/sessions" active={page === "sessions" || page === ""} label="Sessions" />
      <NavItem to="/tokens" active={page === "tokens"} label="Tokens" />
      {hub?.user.role === "admin" ? (
        <NavItem to="/admin" active={page === "admin"} label="Admin" />
      ) : null}
      <NavItem to="/settings" active={page === "settings"} label="Settings" />
    </>
  );

  return (
    <div className="flex h-full min-w-0 flex-col overflow-x-clip">
      <header className="safe-t flex shrink-0 items-center gap-1 border-b border-zinc-200 bg-white px-2 py-1.5 sm:gap-2 sm:px-3 dark:border-zinc-800 dark:bg-zinc-900">
        <span className="mono shrink-0 text-sm font-semibold tracking-tight">Pi Hub</span>
        {/* Swipe-scrollable on narrow screens: nav never squeezes the rest
            of the bar away (finger scrolling for the bar itself). */}
        <nav className="flex min-w-0 items-center gap-0.5 overflow-x-auto whitespace-nowrap [scrollbar-width:none] sm:ml-1 sm:gap-1">
          {nav}
        </nav>
        <div className="ml-auto flex shrink-0 items-center gap-1 sm:gap-2">
          <span className="mono text-[9px] text-zinc-400 dark:text-zinc-600" title="web build (git commit); if this is not the latest deploy, the tab was not really reloaded">
            {__BUILD__}
          </span>
          <Badge tone={wsConnected ? "green" : "amber"}>
            <Dot live={wsConnected} />
            {/* words always visible: a phone must show *why* the dot changed */}
            <span>{wsConnected ? "live" : "reconnecting"}</span>
          </Badge>
          <span className="meta hidden md:inline">{hub?.user.username}</span>
          <Button size="sm" variant="ghost" onClick={() => hub?.logout()} tooltip="Sign out">
            <span className="hidden sm:inline">Sign out</span>
            <span aria-hidden className="sm:hidden">⏻</span>
          </Button>
        </div>
      </header>

      {page === "tokens" ? <Tokens /> : null}
      {page === "admin" ? <Admin /> : null}
      {page === "settings" ? <Settings /> : null}
      {page !== "tokens" && page !== "admin" && page !== "settings" ? <Workspace route={route} /> : null}
    </div>
  );
}

function NavItem({ to, active, label }: { to: string; active: boolean; label: string }) {
  return (
    <a
      href={`#${to}`}
      className={cx(
        "shrink-0 rounded px-1.5 py-1 text-xs font-medium sm:px-2 sm:py-1 sm:text-[13px]",
        active
          ? "bg-zinc-200/80 text-zinc-900 dark:bg-zinc-800 dark:text-zinc-100"
          : "text-zinc-500 hover:bg-zinc-100 hover:text-zinc-800 dark:hover:bg-zinc-800/70 dark:hover:text-zinc-200",
      )}
    >
      {label}
    </a>
  );
}
