import type { ServerFrame } from "../types";

type Handler = (frame: ServerFrame) => void;

/**
 * Browser WebSocket client for /api/v1/browser/ws.
 * Cookie auth, same-origin. Reconnects with exponential backoff (1s → 20s)
 * and sends `{v:1,type:"ping"}`; server replies `pong`.
 *
 * Mobile reality (phone sleeps → network dies mid-sleep): the socket usually
 * never fires `close`, it just rots with readyState OPEN. Recovery therefore
 * cannot rely on onclose. Three layers:
 *  1. pong freshness: pings every 15s; if no answer for 40s the socket is
 *     declared dead and replaced;
 *  2. wake hooks: returning to a visible tab re-opens when pongs went stale
 *     (>10s — always true after sleep, since timers freeze); an `online`
 *     event (wifi↔lte) reconnects immediately;
 *  3. every *re*-open emits a local `resync` frame so the UI refetches the
 *     event window - the socket only delivers what happens after it opens.
 */
export class HubSocket {
  private ws: WebSocket | null = null;
  private handlers = new Map<string, Set<Handler>>();
  private statusHandlers = new Set<(s: HubSocketState) => void>();
  private ping: number | null = null;
  private retry: number | null = null;
  private backoff = 1000;
  private closed = true;
  private lastPongAt = 0;
  private everOpened = false;

  connect(): void {
    if (!this.closed) return;
    this.closed = false;
    this.open();
  }

  private url(): string {
    return `${location.protocol === "https:" ? "wss:" : "ws:"}//${location.host}/api/v1/browser/ws`;
  }

  private open(): void {
    if (this.closed) return;
    let ws: WebSocket;
    try {
      ws = new WebSocket(this.url());
    } catch {
      this.scheduleReconnect();
      return;
    }
    this.ws = ws;

    ws.onopen = () => {
      if (this.ws !== ws) return; // superseded by forceReconnect meanwhile
      this.backoff = 1000;
      this.lastPongAt = Date.now();
      const reopen = this.everOpened;
      this.everOpened = true;
      this.fire("open");
      this.startPing();
      if (reopen) {
        // frames missed while down are gone forever over the wire: tell the
        // UI to refetch (Conversation remounts, store refreshes)
        this.handlers.get("resync")?.forEach((h) => h({ v: 1, type: "resync" } as ServerFrame));
      }
    };
    ws.onmessage = (ev) => {
      let frame: ServerFrame;
      try {
        frame = JSON.parse(String(ev.data)) as ServerFrame;
      } catch {
        return;
      }
      if (!frame || typeof frame.type !== "string") return;
      if (frame.type === "pong") {
        this.lastPongAt = Date.now();
        // Keepalive answer only. Must NOT fire a status event: pongs arrive
        // forever on a healthy socket, and any non-"open" status here pins
        // the UI to "reconnecting" while everything works.
        return;
      }
      this.handlers.get(frame.type)?.forEach((h) => h(frame));
      this.handlers.get("*")?.forEach((h) => h(frame));
    };
    ws.onclose = () => {
      if (this.ws !== ws) return; // superseded socket; the replacement owns recovery
      this.ws = null;
      this.stopPing();
      this.fire("closed");
      this.scheduleReconnect();
    };
    ws.onerror = () => {
      try {
        ws.close();
      } catch {
        /* handled by onclose */
      }
    };
  }

  private scheduleReconnect(): void {
    if (this.closed || this.retry !== null) return;
    const delay = this.backoff;
    this.backoff = Math.min(this.backoff * 2, 20000);
    this.retry = window.setTimeout(() => {
      this.retry = null;
      this.open();
    }, delay);
  }

  private startPing(): void {
    this.stopPing();
    this.ping = window.setInterval(() => {
      if (Date.now() - this.lastPongAt > 40_000) {
        // dead half-open socket (typical after phone sleep): onclose may
        // never arrive, so declare it dead ourselves and replace it
        this.forceReconnect();
        return;
      }
      if (this.ws?.readyState === WebSocket.OPEN) {
        this.ws.send(JSON.stringify({ v: 1, type: "ping" }));
      }
    }, 15_000);
  }

  /** Replace the current socket now (no backoff). */
  forceReconnect(): void {
    if (this.closed) return;
    const ws = this.ws;
    this.ws = null; // supersedes ws: its late close/error events are ignored
    this.stopPing();
    if (this.retry !== null) {
      window.clearTimeout(this.retry);
      this.retry = null;
    }
    this.backoff = 1000;
    try {
      ws?.close();
    } catch {
      /* already gone */
    }
    this.open();
  }

  /** Reconnect unless the socket is open AND pong-fresh (maxSilenceMs). */
  reconnectIfStale(maxSilenceMs: number): void {
    if (this.closed) return;
    const fresh = Date.now() - this.lastPongAt <= maxSilenceMs;
    if (this.ws?.readyState === WebSocket.OPEN && fresh) return;
    this.forceReconnect();
  }

  private stopPing(): void {
    if (this.ping !== null) {
      window.clearInterval(this.ping);
      this.ping = null;
    }
  }

  private fire(s: HubSocketState): void {
    this.statusHandlers.forEach((h) => h(s));
  }

  /** Subscribe to one frame type, or "*" for all data frames. Returns unsubscribe. */
  on(type: string, handler: Handler): () => void {
    const set = this.handlers.get(type) ?? new Set<Handler>();
    set.add(handler);
    this.handlers.set(type, set);
    return () => {
      set.delete(handler);
    };
  }

  onStatus(handler: (s: HubSocketState) => void): () => void {
    this.statusHandlers.add(handler);
    return () => {
      this.statusHandlers.delete(handler);
    };
  }

  get state(): HubSocketState {
    if (!this.ws) return "closed";
    switch (this.ws.readyState) {
      case WebSocket.OPEN:
        return "open";
      case WebSocket.CONNECTING:
        return "connecting";
      default:
        return "closed";
    }
  }

  close(): void {
    this.closed = true;
    this.stopPing();
    if (this.retry !== null) {
      window.clearTimeout(this.retry);
      this.retry = null;
    }
    const ws = this.ws;
    this.ws = null;
    this.handlers.clear();
    this.statusHandlers.clear();
    try {
      ws?.close();
    } catch {
      /* ignore */
    }
  }
}

export type HubSocketState = "open" | "connecting" | "closed";

let singleton: HubSocket | null = null;

export function hubSocket(): HubSocket {
  if (!singleton) {
    singleton = new HubSocket();
    // Wake paths: browsers freeze timers and strangle sockets while a phone
    // sleeps. Coming back must actively verify/replace the connection.
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "visible") singleton?.reconnectIfStale(10_000);
    });
    window.addEventListener("online", () => singleton?.forceReconnect());
    singleton.connect();
  }
  return singleton;
}

export function closeHubSocket(): void {
  singleton?.close();
  singleton = null;
}
