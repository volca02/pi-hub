import { useCallback, useEffect, useMemo, useState } from "react";
import { api, errMsg } from "./api";
import { closeHubSocket, hubSocket } from "./ws";
import type {
  Command,
  EventRow,
  Installation,
  ServerFrame,
  SessionSummary,
  User,
} from "../types";

export interface HubStore {
  user: User;
  sessions: SessionSummary[];
  installations: Installation[];
  commands: Record<string, Command[]>;
  wsConnected: boolean;
  refresh: () => Promise<void>;
  loadCommands: (sessionId: string) => Promise<void>;
  logout: () => Promise<void>;
}

/**
 * Owns all server state: initial fetch of /me, /installations, /sessions and
 * applies browser WS frames (session.event / session.upsert /
 * installation.upsert / command.update) on top.
 */
export function useHubStore(onUnauthorized: () => void, ready: boolean): HubStore | null {
  const [user, setUser] = useState<User | null>(null);
  const [sessions, setSessions] = useState<SessionSummary[]>([]);
  const [installations, setInstallations] = useState<Installation[]>([]);
  const [commands, setCommands] = useState<Record<string, Command[]>>({});
  const [wsConnected, setWsConnected] = useState(false);

  // a reconnect means the socket missed whatever happened while it was
  // dead: re-pull the world (sessions, installs) so live gauges - busy,
  // unread transitions - are never left mid-story
  useEffect(() => {
    if (wsConnected) refresh().catch(() => undefined);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [wsConnected]);



  const refresh = useCallback(async () => {
    const [me, installs, sess] = await Promise.all([api.me(), api.get<any>("/installations"), api.get<any>("/sessions")]);
    setUser(me.user);
    setInstallations(Array.isArray(installs?.installations) ? installs.installations : []);
    setSessions(Array.isArray(sess?.sessions) ? sess.sessions : []);
  }, []);

  useEffect(() => {
    if (!ready) return;
    let alive = true;
    refresh().catch((e) => {
      if (!alive) return;
      if (errMsg(e) && /401|invalid|unauthorized/i.test(errMsg(e))) onUnauthorized();
    });
    return () => {
      alive = false;
    };
  }, [ready, refresh, onUnauthorized]);

  const loadCommands = useCallback(async (sessionId: string) => {
    try {
      const res = await api.get<{ commands: Command[] }>(
        `/sessions/${encodeURIComponent(sessionId)}/commands`,
      );
      const list = Array.isArray(res?.commands) ? res.commands : [];
      setCommands((prev) => ({ ...prev, [sessionId]: list }));
    } catch {
      /* command list is non-critical */
    }
  }, []);

  /* ------------------------------ websocket ------------------------------ */
  useEffect(() => {
    if (!user) return;
    const sock = hubSocket();

    const off = sock.on("*", (frame: ServerFrame) => {
      switch (frame.type) {
        case "session.upsert": {
          const s = frame.session;
          if (!s?.id) break;
          setSessions((prev) => {
            const i = prev.findIndex((x) => x.id === s.id);
            if (i < 0) return [s, ...prev];
            const next = prev.slice();
            next[i] = { ...next[i], ...s };
            return next;
          });
          break;
        }
        case "installation.upsert": {
          const inst = frame.installation;
          if (!inst?.id) break;
          setInstallations((prev) => {
            const i = prev.findIndex((x) => x.id === inst.id);
            if (i < 0) return [...prev, inst];
            const next = prev.slice();
            next[i] = { ...next[i], ...inst };
            return next;
          });
          break;
        }
        case "command.update": {
          const c = frame.command;
          if (!c?.id || !c.session_id) break;
          setCommands((prev) => {
            const list = prev[c.session_id];
            if (!list) return prev;
            const i = list.findIndex((x) => x.id === c.id);
            const next = list.slice();
            if (i < 0) next.unshift(c);
            else next[i] = { ...next[i], ...c };
            return { ...prev, [c.session_id]: next };
          });
          break;
        }
        case "session.event":
        default:
          break; // event rows are handled by the open conversation
      }
    });

    const offStatus = sock.onStatus((s) => setWsConnected(s === "open"));
    setWsConnected(sock.state === "open");
    return () => {
      off();
      offStatus();
    };
  }, [user]);

  const logout = useCallback(async () => {
    try {
      await api.logout();
    } catch {
      /* session already gone */
    }
    closeHubSocket();
  }, []);

  return useMemo(
    () =>
      user
        ? {
            user,
            sessions,
            installations,
            commands,
            wsConnected,
            refresh,
            loadCommands,
            logout,
          }
        : null,
    [user, sessions, installations, commands, wsConnected, refresh, loadCommands, logout],
  );
}

/** Apply a live `session.event` frame to a session summary (context/meta/state). */
export function mergeEventIntoSession(s: SessionSummary, ev: EventRow): SessionSummary {
  const p = (ev.payload ?? {}) as Record<string, unknown>;
  const next = { ...s, last_event_at: ev.created_at };
  if (ev.kind === "session.meta") {
    if (typeof p.name === "string") next.name = p.name;
    if (typeof p.model === "string") next.model = p.model;
    if (typeof p.thinking_level === "string") next.thinking_level = p.thinking_level;
    if (typeof p.cwd === "string") next.cwd = p.cwd;
    if (typeof p.context_used === "number") next.context_used = p.context_used;
    if (typeof p.context_max === "number") next.context_max = p.context_max;
  }
  return next;
}
