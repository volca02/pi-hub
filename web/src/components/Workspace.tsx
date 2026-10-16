import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { EventRow } from "../types";
import { hubSocket } from "../lib/ws";
import { navigate } from "../lib/router";
import { useHub } from "../lib/hub";
import Sidebar from "./Sidebar";
import Conversation from "./Conversation";
import Composer from "./Composer";
import ContextPanel from "./ContextPanel";
import { Button, cx } from "./ui";

export default function Workspace({ route }: { route: string[] }) {
  const hub = useHub();
  const [drawer, setDrawer] = useState<"none" | "sidebar" | "context">("none");
  const [refreshKey, setRefreshKey] = useState(0);
  const tailRef = useRef<((ev: EventRow) => void) | null>(null);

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

  /* keep the selection valid */
  useEffect(() => {
    if (selectedId || hub.sessions.length === 0) return;
    const first = hub.sessions[0];
    if (first) navigate(`/sessions/${first.id}`);
  }, [selectedId, hub.sessions]);

  useEffect(() => {
    if (!selectedId) return;
    setDrawer("none");
    void hub.loadCommands(selectedId);
  }, [selectedId, hub]);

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

  const reload = () => {
    if (selectedId) void hub.loadCommands(selectedId);
    setRefreshKey((k) => k + 1);
  };

  return (
    <div className="grid min-h-0 flex-1 lg:grid-cols-[17rem_minmax(0,1fr)] xl:grid-cols-[17rem_minmax(0,1fr)_21rem]">
      {/* backdrop for mobile drawers */}
      {drawer !== "none" ? (
        <div
          className="fixed inset-0 z-30 bg-black/50 lg:hidden"
          onClick={() => setDrawer("none")}
          aria-hidden
        />
      ) : null}

      <Sidebar
        sessions={hub.sessions}
        installations={hub.installations}
        selectedId={selectedId}
        onSelect={(id) => navigate(`/sessions/${id}`)}
        onRefresh={() => hub.refresh()}
        className={cx(
          "min-h-0 border-r border-zinc-200 dark:border-zinc-800",
          "fixed inset-y-0 left-0 z-40 w-[19rem] max-w-[85vw] transition-transform lg:static lg:z-auto lg:w-auto lg:translate-x-0",
          drawer === "sidebar" ? "translate-x-0" : "-translate-x-full",
        )}
      />

      <main className="flex min-h-0 min-w-0 flex-col">
        <div className="flex items-center gap-2 border-b border-zinc-200 px-2 py-1.5 lg:hidden dark:border-zinc-800">
          <Button size="sm" onClick={() => setDrawer(drawer === "sidebar" ? "none" : "sidebar")}>
            Sessions
          </Button>
          <Button size="sm" onClick={() => setDrawer(drawer === "context" ? "none" : "context")}>
            Details
          </Button>
          {!hub.wsConnected ? <span className="meta">socket offline</span> : null}
        </div>

        {session ? (
          <>
            <Conversation
              key={session.id}
              session={session}
              refreshKey={refreshKey}
              registerTail={registerTail}
            />
            <Composer
              session={session}
              commands={commands}
              capabilities={capabilities}
              busy={busy}
              onSubmitted={() => {
                reload();
                void hub.refresh();
              }}
            />
          </>
        ) : (
          <div className="flex flex-1 items-center justify-center p-6">
            <div className="max-w-sm text-center">
              <p className="text-sm font-medium">No session selected</p>
              <p className="meta mt-1">
                Sessions appear here as soon as a Pi process with the Hub extension connects. Create
                an installation token from the Tokens page to get started.
              </p>
            </div>
          </div>
        )}
      </main>

      {session ? (
        <ContextPanel
          session={session}
          installation={installation}
          commands={commands}
          busy={busy}
          onChanged={reload}
          className={cx(
            "border-l border-zinc-200 dark:border-zinc-800",
            "fixed inset-y-0 right-0 z-40 w-[20rem] max-w-[90vw] transition-transform xl:static xl:z-auto xl:w-auto xl:translate-x-0",
            drawer === "context" ? "translate-x-0" : "translate-x-full xl:translate-x-0",
          )}
        />
      ) : (
        <div className="hidden xl:block" />
      )}
    </div>
  );
}
