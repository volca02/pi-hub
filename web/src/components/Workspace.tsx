import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { EventRow, SlashCommand } from "../types";
import { hubSocket } from "../lib/ws";
import { navigate } from "../lib/router";
import { useHub } from "../lib/hub";
import { api, errMsg } from "../lib/api";
import Sidebar from "./Sidebar";
import SessionJump from "./SessionJump";
import Conversation from "./Conversation";
import Composer from "./Composer";
import { cx } from "./ui";

export default function Workspace({ route }: { route: string[] }) {
  /* `s` anywhere off-text opens the session jump - keyboard-first like the
     terminal everyone is already living in */
  const [jumpOpen, setJumpOpen] = useState(false);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement | null;
      if (t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.isContentEditable)) return;
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      if (e.key === "s") {
        e.preventDefault();
        setJumpOpen(true);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);
  const hub = useHub();
  const [drawer, setDrawer] = useState<"none" | "sidebar">("none");
  const [refreshKey, setRefreshKey] = useState(0);
  const [sendTick, setSendTick] = useState(0);
  const [piCommands, setPiCommands] = useState<SlashCommand[]>([]);
  const tailRef = useRef<((ev: EventRow) => void) | null>(null);

  /* desktop sidebar collapse (persisted); on phones the same control toggles
     the drawer — the floating tab lives on the panel's right edge */
  const [navOpen, setNavOpen] = useState(() => localStorage.getItem("pihub.nav") !== "0");
  const [wide, setWide] = useState(() => window.matchMedia("(min-width: 1024px)").matches);
  useEffect(() => {
    const mq = window.matchMedia("(min-width: 1024px)");
    const on = () => setWide(mq.matches);
    mq.addEventListener("change", on);
    return () => mq.removeEventListener("change", on);
  }, []);
  const navShown = wide ? navOpen : drawer === "sidebar";
  const toggleNav = () => {
    if (wide) {
      setNavOpen((v) => {
        localStorage.setItem("pihub.nav", v ? "0" : "1");
        return !v;
      });
    } else {
      setDrawer((d) => (d === "sidebar" ? "none" : "sidebar"));
    }
  };

  const selectedId = route[0] === "sessions" ? (route[1] ?? null) : null;

  /* live event pump → open conversation */
  useEffect(() => {
    const sock = hubSocket();
    return sock.on("session.event", (frame) => {
      if (frame.type === "session.event") tailRef.current?.(frame.event);
    });
  }, []);

  /* Esc closes an open mobile drawer */
  useEffect(() => {
    const onEsc = () => setDrawer("none");
    window.addEventListener("pi-hub:esc", onEsc);
    return () => window.removeEventListener("pi-hub:esc", onEsc);
  }, []);

  /* socket re-opened after a drop (phone sleep, wifi↔lte): frames missed while
     down never arrive over the wire - refetch the store and bump refreshKey so
     the conversation re-pages its event window from the server */
  useEffect(() => {
    const sock = hubSocket();
    return sock.on("resync", () => {
      void hub.refresh();
      setRefreshKey((k) => k + 1);
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [hub.refresh]);

  /* keep the selection valid */
  useEffect(() => {
    if (selectedId || hub.sessions.length === 0) return;
    const first = hub.sessions[0];
    if (first) navigate(`/sessions/${first.id}`);
  }, [selectedId, hub.sessions]);

  /* the drawer is per-selection UI state; do NOT depend on `hub` here — its
     value changes on every socket frame, which would close an open drawer
     a moment after the user opened it */
  useEffect(() => {
    if (selectedId) setDrawer("none");
  }, [selectedId]);

  /* load the command list once per selection. Do NOT depend on `hub`: this
     call mutates the store, `hub`'s identity changes, the effect re-fires -
     a self-sustaining ~1000 req/s fetch loop (observed in the wild). The
     callback identity is stable; live updates arrive over the socket. */
  const loadCommands = hub.loadCommands;
  useEffect(() => {
    if (selectedId) void loadCommands(selectedId);
  }, [selectedId, loadCommands]);

  const registerTail = useCallback((fn: (ev: EventRow) => void) => {
    tailRef.current = fn;
  }, []);

  const session = useMemo(
    () => hub.sessions.find((s) => s.id === selectedId) ?? null,
    [hub.sessions, selectedId],
  );
  const installation = useMemo(
    () => (session ? (hub.installations.find((i) => i.id === session.installation_id) ?? null) : null),
    [hub.installations, session],
  );
  const capabilities = useMemo(() => {
    const set = new Set<string>();
    for (const r of installation?.runtimes ?? []) {
      if (r.connected) for (const c of r.capabilities ?? []) set.add(c);
    }
    return [...set];
  }, [installation]);

  const commands = (selectedId && hub.commands[selectedId]) || [];
  const busy = commands.some((c) => c.status === "executing" || c.status === "acknowledged");
  const [cmdError, setCmdError] = useState<string | null>(null);

  const sendInterrupt = useCallback(async () => {
    if (!selectedId) return;
    try {
      const idem = `${Date.now().toString(36)}-int`;
      await api.post(`/sessions/${encodeURIComponent(selectedId)}/commands`, {
        kind: "interrupt",
        payload: {},
        idempotency_key: idem,
      });
      setCmdError(null);
      void hub.loadCommands(selectedId);
    } catch (e) {
      setCmdError(errMsg(e));
    }
  }, [selectedId, hub]);

  const reload = () => {
    if (selectedId) void hub.loadCommands(selectedId);
    setRefreshKey((k) => k + 1);
  };

  const sendArchive = useCallback(async () => {
    if (!selectedId || !session) return;
    try {
      await api.post(`/sessions/${encodeURIComponent(selectedId)}/archive`, {
        archived: !session.archived,
      });
      setCmdError(null);
      await hub.refresh();
    } catch (e) {
      setCmdError(errMsg(e));
    }
  }, [selectedId, session, hub]);

  return (
    <div
      className={cx(
        "relative grid min-h-0 flex-1",
        navOpen ? "lg:grid-cols-[17rem_minmax(0,1fr)]" : "lg:grid-cols-[0px_minmax(0,1fr)]",
      )}
    >
      {/* backdrop for mobile drawers */}
      {drawer !== "none" ? (
        <div
          className="fixed inset-0 z-30 bg-black/50 lg:hidden"
          onClick={() => setDrawer("none")}
          aria-hidden
        />
      ) : null}

      {jumpOpen ? (
        <SessionJump
          sessions={hub.sessions}
          onClose={() => setJumpOpen(false)}
          onPick={(id) => {
            setJumpOpen(false);
            navigate(`/sessions/${id}`);
          }}
        />
      ) : null}

      <Sidebar
        sessions={hub.sessions}
        installations={hub.installations}
        selectedId={selectedId}
        onSelect={(id) => navigate(`/sessions/${id}`)}
        onRefresh={() => hub.refresh()}
        onClose={() => setDrawer("none")}
        className={cx(
          "min-h-0 border-r border-zinc-200 dark:border-zinc-800",
          "fixed inset-y-0 left-0 z-40 w-[19rem] max-w-[85vw] transition-transform lg:static lg:z-auto lg:w-auto lg:translate-x-0",
          drawer === "sidebar" ? "translate-x-0" : "-translate-x-full",
          !navOpen && "lg:hidden",
        )}
      />

      {/* floating panel edge toggle: opens/closes the sessions panel, hovers
          over the center area at its right border */}
      <button
        type="button"
        onClick={toggleNav}
        aria-label="Toggle sessions panel"
        title="Toggle sessions panel"
        className={cx(
          "absolute top-1/2 z-50 flex h-12 w-5 -translate-y-1/2 items-center justify-center",
          "rounded-r-md border border-l-0 border-zinc-300 bg-white/95 text-[11px] text-zinc-500 shadow-sm",
          "hover:bg-white hover:text-zinc-800 dark:border-zinc-700 dark:bg-zinc-800/95 dark:text-zinc-400 dark:hover:bg-zinc-700",
          "transition-[left] duration-200",
          navShown ? "left-[19rem] lg:left-[17rem]" : "left-0",
        )}
      >
        {navShown ? "‹" : "›"}
      </button>

      <main className="flex min-h-0 min-w-0 flex-col">

        {session ? (
          <>
            <Conversation
              key={session.id}
              session={session}
              allSessions={hub.sessions}
              refreshKey={refreshKey}
              wsConnected={hub.wsConnected}
              registerTail={registerTail}
              commands={commands}
              capabilities={capabilities}
              busy={busy}
              onInterrupt={() => void sendInterrupt()}
              onArchive={() => void sendArchive()}
              onCommandsChanged={reload}
              onPiCommands={setPiCommands}
              sendTick={sendTick}
            />
            <Composer
              session={session}
              capabilities={capabilities}
              piCommands={piCommands}
              onSubmitted={() => {
                reload();
                void hub.refresh();
                // your own message is the thing you want to see: a send
                // re-engages follow-to-bottom no matter where the view sits
                setSendTick((t) => t + 1);
              }}
            />
            {cmdError ? (
              <p role="alert" className="border-t border-red-500/30 bg-red-500/10 px-3 py-1 text-xs text-red-600 dark:text-red-400">
                {cmdError}
              </p>
            ) : null}
          </>
        ) : (
          <div className="flex flex-1 items-center justify-center p-6">
            <div className="max-w-sm text-center">
              {selectedId ? (
                /* a dead link is an error, not the empty-state pitch */
                <>
                  <p className="mono text-sm font-medium text-red-600 dark:text-red-400">session not found</p>
                  <p className="meta mt-1">
                    <span className="mono">{selectedId}</span> is not in your session list - it was deleted, archived away, or the link is from
                    another hub.
                  </p>
                </>
              ) : (
                <>
                  <p className="text-sm font-medium">No session selected</p>
                  <p className="meta mt-1">
                    Sessions appear here as soon as a Pi process with the Hub extension connects. Create an installation token from the Tokens page
                    to get started.
                  </p>
                </>
              )}
            </div>
          </div>
        )}
      </main>
    </div>
  );
}
