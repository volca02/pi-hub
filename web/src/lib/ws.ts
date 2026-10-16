import type { ServerFrame } from "../types";

type Handler = (frame: ServerFrame) => void;

/**
 * Browser WebSocket client for /api/v1/browser/ws.
 * Cookie auth, same-origin. Reconnects with exponential backoff (1s → 20s)
 * and sends `{v:1,type:"ping"}` every 20s; server replies `pong`.
 */
export class HubSocket {
  private ws: WebSocket | null = null;
  private handlers = new Map<string, Set<Handler>>();
  private statusHandlers = new Set<(s: HubSocketState) => void>();
  private ping: number | null = null;
  private retry: number | null = null;
  private backoff = 1000;
  private closed = true;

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
      this.backoff = 1000;
      this.fire("open");
      this.startPing();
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
        // Keepalive answer only. Must NOT fire a status event: pongs arrive
        // forever on a healthy socket, and any non-"open" status here pins
        // the UI to "reconnecting" while everything works.
        return;
      }
      this.handlers.get(frame.type)?.forEach((h) => h(frame));
      this.handlers.get("*")?.forEach((h) => h(frame));
    };
    ws.onclose = () => {
      this.stopPing();
      if (this.ws === ws) this.ws = null;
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
      if (this.ws?.readyState === WebSocket.OPEN) {
        this.ws.send(JSON.stringify({ v: 1, type: "ping" }));
      }
    }, 20000);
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
    singleton.connect();
  }
  return singleton;
}

export function closeHubSocket(): void {
  singleton?.close();
  singleton = null;
}
