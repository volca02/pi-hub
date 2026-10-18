/**
 * Pure, dependency-injected WebSocket connection worker.
 *
 * All timers are supplied by the caller (pi's runtime / tests) so this module
 * has no ambient side effects. Every async callback carries the generation
 * token `gen`; callbacks from an obsolete generation are immediate no-ops.
 *
 * Contract (docs/internal-contract.md):
 *   hello -> hello.ok (epoch, last_seq, needs_snapshot) ; replay buffered
 *   canonicals with seq > hello.ok.last_seq; event.ack trims the buffer;
 *   heartbeats every heartbeat_interval_ms; stale link if no server frame for
 *   2.5 intervals; command.execute / snapshot.request are forwarded to deps.
 */

import {
  buildEventFrame,
  classOf,
  decodeFrame,
  encodeFrame,
  frameByteLength,
  PROTOCOL_VERSION,
  type ChainCheckFrame,
  type ChainInboundFrame,
  type ChainRefFrame,
  type ActiveSessionInfo,
  type CommandExecuteFrame,
  type HelloFrame,
  type HelloOkFrame,
  type InboundFrame,
  type SessionMetaFrame,
  type SnapshotRequestFrame,
} from "./protocol.ts";
import type { OutboxRecord } from "./outbox.ts";

export interface WebSocketLike {
  send(data: string): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: string, listener: (ev: any) => void): void;
  readyState?: number;
}

export type WebSocketFactory = (
  url: string,
  opts: { headers?: Record<string, string>; protocols?: string[] },
) => WebSocketLike;

export interface TickHandle {
  cancel(): void;
}

export interface ConnectionDeps {
  wsUrl: string;
  token: string;
  runtimeId: string;
  gen: number;
  /** Current generation token getter; callbacks no-op when it changed. */
  currentGen: () => number;
  machineName: string;
  piVersion: string;
  extVersion: string;
  capabilities: string[];
  /** Plain session info captured from live contexts (never a ctx object). */
  getActiveSession: () => SessionMetaFrame | null;
  isBusy: () => boolean;
  outboxStats: () => { events: number; bytes: number; droppedIntermediate: number; resyncRequired: boolean };
  sendBuffer: OutboxRecord[];
  /** Move records from the outbox into sendBuffer. Returns moved count. */
  pumpOutbox: () => number;
  /** Build a history snapshot frame (may be async; must never throw).
   * `maxBytes` is the hard wire budget: the builder MUST return a payload
   * that serializes within it (the worker has no way to shrink it).
   * LEGACY: present only for snapshot-protocol runtimes. Chain runtimes
   * leave it unset, which disables every snapshot code path in the worker. */
  buildSnapshot?: (reason: "gap" | "cold" | "resync", maxBytes: number) => Promise<unknown | null>;
  enqueueSnapshot?: (payload: unknown) => void;
  /** Chain sync v2: ref advertisement for hello, and chain frame delivery. */
  helloRefs?: () => ChainRefFrame[] | null;
  onChain?: (frame: ChainInboundFrame) => void;
  onCommand: (frame: CommandExecuteFrame) => void;
  onState: (s: "connecting" | "auth" | "synced" | "syncing" | "offline" | "error" | "degraded") => void;
  /** Called on close codes that mean the token is dead (4401/4403). */
  onAuthFailure: (code: number) => void;
  lastSeqSent: () => number;
  setLastError: (msg: string) => void;
  setConnectedSince: (ms: number | null) => void;
  log: (msg: string) => void;
  /** Low-level send (used for command.status frames). false when not connected. */
  sendRaw?: (text: string) => boolean;
  setTimeout: (fn: () => void, ms: number) => TickHandle;
  now: () => number;
  wsFactory: WebSocketFactory;
  /** Test hook: inspect frames the worker sent. */
  onSend?: (frame: unknown) => void;
  /** Random source for reconnect backoff jitter (injectable for tests). */
  random?: () => number;
  onHelloOk?: (frame: HelloOkFrame) => void;
}

const BACKOFF_BASE_MS = 1000;
const BACKOFF_CAP_MS = 30000;
const DEFAULT_HEARTBEAT_MS = 15000;

// Snapshot sizing: a history.snapshot must always fit in one event frame.
// The build budget is a fraction of max_frame_bytes (envelope + session meta
// + JSON escaping headroom); each consecutive oversize drop halves it. A
// hard attempt cap makes the oversize path bounded work, never a loop.
const SNAPSHOT_BUDGET_FACTOR = 0.6;
const SNAPSHOT_BUDGET_MIN_FACTOR = 0.03;
const SNAPSHOT_MIN_BUDGET_BYTES = 1024;
const MAX_SNAPSHOT_OVERSIZE_ATTEMPTS = 6;

export class ConnectionWorker {
  private ws: WebSocketLike | null = null;
  private closed = false;
  private helloTimer: TickHandle | null = null;
  private heartbeatTimer: TickHandle | null = null;
  private staleTimer: TickHandle | null = null;
  private reconnectTimer: TickHandle | null = null;
  private attempt = 0;
  /** set once subprotocol offers proved useless (see authOptions) */
  private legacyAuth = false;
  private protoFails = 0;
  private heartbeatMs = DEFAULT_HEARTBEAT_MS;
  private maxFrameBytes = 262144;
  private lastSeq = 0; // highest seq we believe the server durably received (per hello.ok)
  private seq = 0; // next seq to send (assigned at first send, monotonic per runtime)
  private awaitingAck = false;
  private helloOk: HelloOkFrame | null = null;
  private needsSnapshot = false;
  private snapshotInFlight = false;
  private snapshotBudgetFactor = SNAPSHOT_BUDGET_FACTOR;
  private oversizeSnapshots = 0;
  private stalledTimer: TickHandle | null = null;
  private batchTimer: TickHandle | null = null;

  private deps: ConnectionDeps;

  constructor(deps: ConnectionDeps) {
    this.deps = deps;
  }

  /** Start the worker. Idempotent-ish: call once per generation. */
  start(): void {
    if (this.closed) return;
    this.connect();
  }

  /** Idempotent teardown. Clears all timers, closes socket. */
  close(reason = "shutdown"): void {
    if (this.closed) return;
    this.closed = true;
    this.cancelTimers();
    const ws = this.ws;
    this.ws = null;
    if (ws) {
      try {
        ws.close();
      } catch {
        /* ignore */
      }
    }
    this.deps.setConnectedSince(null);
    this.deps.log(`connection closed (${reason})`);
  }

  /** Ask the worker to request a snapshot ASAP (legacy runtimes only). */
  requestSnapshot(reason: "gap" | "cold" | "resync"): void {
    if (this.closed || !this.legacySnapshotEnabled()) return;
    this.needsSnapshot = true;
    void this.maybeSendSnapshot(reason);
  }

  /** New event enqueued: try to send immediately. Called from pi event
   * handlers via a microtask — pump itself stays synchronous. */
  kick(): void {
    if (this.closed) return;
    queueMicrotask(() => {
      if (this.alive() && this.helloOk) this.pump();
    });
  }

  /**
   * Delayed pump for transient (delta/tool.update) events. Batching is what
   * makes the outbox coalescer actually merge: without it, every streamed
   * token is drained and sent as its own frame and its own server row.
   * Canonical events still use kick() and flush the batch early with them.
   */
  kickSoon(ms: number): void {
    if (this.closed || this.batchTimer) return;
    this.batchTimer = this.deps.setTimeout(() => {
      this.batchTimer = null;
      if (this.alive() && this.helloOk) this.pump();
    }, Math.max(0, ms));
  }

  // -------------------------------------------------------------------------
  // internals
  // -------------------------------------------------------------------------

  /** Wire budget advertised by the server; used to size chain.push chunks. */
  get frameBudget(): number {
    return this.maxFrameBytes;
  }

  private legacySnapshotEnabled(): boolean {
    return typeof this.deps.buildSnapshot === "function";
  }

  private alive(): boolean {
    return !this.closed && this.deps.currentGen() === this.deps.gen;
  }

  private cancelTimers(): void {
    for (const t of [this.helloTimer, this.heartbeatTimer, this.staleTimer, this.reconnectTimer, this.stalledTimer, this.batchTimer]) {
      if (t) t.cancel();
    }
    this.helloTimer = null;
    this.heartbeatTimer = null;
    this.staleTimer = null;
    this.reconnectTimer = null;
    this.stalledTimer = null;
    this.batchTimer = null;
  }

  private backoffMs(): number {
    const cap = Math.min(BACKOFF_CAP_MS, BACKOFF_BASE_MS * 2 ** Math.min(this.attempt, 10));
    // full jitter
    const rnd = this.deps.random ?? Math.random;
    return rnd() * cap;
  }

  /**
   * Token transport negotiation. New path: the token rides `Sec-WebSocket-
   * Protocol` as an offered `pi-hub-auth.<token>` - the spec-legal channel
   * (custom handshake headers are forbidden, the runtime supports them only
   * as a nonstandard extension). The Authorization header rides along so a
   * server older than the protocol path still authenticates us; such a
   * server will not echo the protocol, the socket will fail to open, and
   * after a few silent failures we stop offering it (legacyAuth) and speak
   * headers only - the one channel every server version understands.
   */
  private authOptions(): { headers?: Record<string, string>; protocols?: string[] } {
    const headers = { Authorization: `Bearer ${this.deps.token}` };
    if (this.legacyAuth) return { headers };
    return { protocols: [`pi-hub-auth.${this.deps.token}`], headers };
  }

  private connect(): void {
    if (!this.alive()) return;
    this.deps.onState("connecting");
    let ws: WebSocketLike;
    try {
      ws = this.deps.wsFactory(this.deps.wsUrl, this.authOptions());
    } catch (e) {
      this.deps.setLastError(`websocket create failed: ${(e as Error).message}`);
      this.scheduleReconnect();
      return;
    }
    // Any previous socket is disposed here: a lingering one keeps firing
    // close events into this worker, each of which would spawn another
    // connect that evicts the live socket - an endless replace-war.
    this.destroySocket();
    this.ws = ws;
    ws.addEventListener("open", () => {
      if (this.ws !== ws) return; // stale socket
      this.onOpen();
    });
    ws.addEventListener("message", (ev: any) => {
      if (this.ws !== ws) return; // stale socket
      this.onMessage(ev);
    });
    ws.addEventListener("close", (ev: any) => {
      // Identity check: only the CURRENT socket's close may act. A replaced
      // or destroyed socket's close arriving here would reconnect and evict
      // the healthy connection, forever.
      if (this.ws !== ws) return;
      this.ws = null;
      this.onClose(ev);
    });
    ws.addEventListener("error", () => {
      if (this.ws !== ws) return; // stale socket
      this.deps.setLastError("websocket error");
    });
    this.helloTimer = this.deps.setTimeout(() => {
      if (!this.alive()) return;
      if (!this.helloOk) {
        this.deps.setLastError("handshake timeout");
        this.destroySocket();
        this.scheduleReconnect();
      }
    }, 10000);
  }

  private destroySocket(): void {
    const ws = this.ws;
    this.ws = null;
    if (ws) {
      try {
        ws.close();
      } catch {
        /* ignore */
      }
    }
  }

  private scheduleReconnect(): void {
    if (!this.alive()) return;
    if (this.reconnectTimer) return; // one pending attempt is enough
    this.cancelHeartbeat();
    this.helloOk = null;
    this.deps.setConnectedSince(null);
    this.deps.onState("offline");
    this.attempt++;
    // Repeated reconnects that never reached `open` while offering the auth
    // subprotocol mean a server that cannot echo it: stop offering. The
    // header path works on every server version, so this can only help.
    if (!this.legacyAuth) {
      this.protoFails++;
      if (this.protoFails >= 3) {
        this.legacyAuth = true;
        this.deps.setLastError("subprotocol handshake never completed; using Authorization header auth");
      }
    }
    const wait = this.backoffMs();
    this.reconnectTimer = this.deps.setTimeout(() => {
      if (!this.alive()) return;
      this.reconnectTimer = null;
      this.connect();
    }, wait);
  }

  private onOpen(): void {
    if (!this.alive()) return;
    this.protoFails = 0;
    this.deps.onState("auth");
    const hello: HelloFrame & { active_session: ActiveSessionInfo | null } = {
      v: PROTOCOL_VERSION as 1,
      type: "hello",
      runtime_id: this.deps.runtimeId,
      machine_name: this.deps.machineName,
      extension_version: this.deps.extVersion,
      pi_version: this.deps.piVersion,
      capabilities: this.deps.capabilities,
      last_seq: Math.max(this.deps.lastSeqSent(), this.lastSeq),
      active_session: this.deps.getActiveSession(),
    };
    const refs = this.deps.helloRefs?.() ?? null;
    if (refs && refs.length > 0) hello.chain = refs;
    this.rawSend(hello);
  }

  private onMessage(ev: any): void {
    if (!this.alive()) return;
    const raw = ev && typeof ev === "object" && "data" in ev ? (ev as any).data : ev;
    const frame: InboundFrame | undefined = decodeFrame(typeof raw === "string" ? raw : raw);
    if (!frame) return;
    this.armStaleTimer();
    switch (frame.type) {
      case "hello.ok":
        this.onHelloOk(frame);
        break;
      case "event.ack":
        this.onAck(frame.seq);
        break;
      case "heartbeat.ok":
        // liveness proven by the stale timer reset above
        break;
      case "command.execute":
        this.deps.onCommand(frame);
        break;
      case "chain.check":
      case "chain.ack":
      case "chain.reject":
        this.deps.onChain?.(frame as ChainInboundFrame);
        break;
      case "snapshot.request":
        if (this.legacySnapshotEnabled()) {
          this.needsSnapshot = true;
          void this.maybeSendSnapshot(frame.reason === "cold" ? "cold" : "gap");
        } else {
          // Chain runtime asked to resync the legacy way: same outcome,
          // negotiated way - full re-push from root.
          const native = this.deps.getActiveSession()?.native_id;
          if (native) this.deps.onChain?.({ v: 1, type: "chain.check", native_id: native, server_tip: null, force: true });
        }
        break;
    }
  }

  private onHelloOk(frame: HelloOkFrame): void {
    if (!this.alive()) return;
    if (this.helloTimer) {
      this.helloTimer.cancel();
      this.helloTimer = null;
    }
    if (typeof frame.protocol === "number" && frame.protocol !== PROTOCOL_VERSION) {
      this.deps.setLastError(`unsupported protocol ${frame.protocol} (want ${PROTOCOL_VERSION})`);
      this.deps.onState("error");
      this.close("protocol-mismatch");
      return;
    }
    this.attempt = 0;
    this.helloOk = frame;
    this.oversizeSnapshots = 0; // new handshake: fresh oversize attempt window
    this.deps.setConnectedSince(this.deps.now());
    this.deps.onHelloOk?.(frame);
    if (typeof frame.heartbeat_interval_ms === "number" && frame.heartbeat_interval_ms > 0) {
      this.heartbeatMs = frame.heartbeat_interval_ms;
    }
    if (typeof frame.max_frame_bytes === "number" && frame.max_frame_bytes > 0) {
      this.maxFrameBytes = frame.max_frame_bytes;
    }
    this.needsSnapshot = this.legacySnapshotEnabled() && (frame.needs_snapshot === true || this.needsSnapshot);

    // Replay buffered un-acked records with seq > server durable cursor.
    const durable = typeof frame.last_seq === "number" ? frame.last_seq : 0;
    this.lastSeq = durable;
    this.trimBuffer(durable);
    this.seq = Math.max(this.seq, this.maxBufferedSeq(), durable);

    // Send the oldest buffered record first, so the server sees a contiguous
    // stream, then flush the rest of the queue.
    this.pump();
    this.sendHeartbeat();
    this.startHeartbeat();
    this.armStaleTimer();
    this.updateSyncState();
  }

  private onAck(seq: number): void {
    if (!this.alive()) return;
    if (seq > this.lastSeq) {
      this.lastSeq = seq;
      this.trimBuffer(seq);
    }
    this.awaitingAck = false;
    this.updateSyncState();
    const head = this.deps.sendBuffer[0];
    if (
      head &&
      head.ev.class === "canonical" &&
      typeof head.seq === "number" &&
      head.seq > this.lastSeq
    ) {
      // The server holds its cursor below our oldest un-acknowledged canonical
      // (a hole in the stream). Re-pumping right now would ping-pong retransmit
      // <->held-ack at wire speed and burn CPU on both ends. Retry at heartbeat
      // cadence instead; the snapshot path (which may have been enqueued at the
      // buffer head meanwhile) is what actually repairs the cursor.
      this.scheduleStalledRetry();
      return;
    }
    this.pump();
  }

  private scheduleStalledRetry(): void {
    if (this.stalledTimer) return;
    this.stalledTimer = this.deps.setTimeout(() => {
      this.stalledTimer = null;
      if (this.alive() && this.helloOk) this.pump();
    }, this.heartbeatMs);
  }

  private trimBuffer(durableSeq: number): void {
    const buf = this.deps.sendBuffer;
    while (buf.length > 0) {
      const first = buf[0];
      if (typeof first.seq === "number" && first.seq <= durableSeq) {
        buf.shift();
      } else {
        break;
      }
    }
  }

  private maxBufferedSeq(): number {
    let max = 0;
    for (const r of this.deps.sendBuffer) {
      if (typeof r.seq === "number" && r.seq > max) max = r.seq;
    }
    return max;
  }

  /** Send buffered records (respecting max_frame_bytes), then pull from outbox. */
  private pump(): void {
    if (!this.alive() || !this.helloOk) return;
    this.deps.pumpOutbox();
    const session = this.deps.getActiveSession() ?? undefined;
    const buf = this.deps.sendBuffer;
    let sentAny = false;
    let idx = 0;
    while (idx < buf.length) {
      const rec = buf[idx];
      // Drop presence records that were superseded later in the buffer (latest-wins).
      if (rec.ev.class === "presence") {
        const newer = buf.slice(idx + 1).some((r) => r.ev.kind === rec.ev.kind);
        if (newer) {
          buf.splice(idx, 1);
          continue;
        }
      }
      const isSnapshot = rec.ev.kind === "history.snapshot";
      // One canonical in flight: canonicals queue behind it. Transients do
      // NOT - streaming deltas must not wait an ack-RTT behind a durable
      // event, and their arrival order is not semantically load-bearing
      // (the hub merges them by message_id).
      if (rec.ev.class === "canonical" && this.awaitingAck && !isSnapshot) {
        idx++;
        continue;
      }
      // Tentative sequence: this.seq advances only when the frame actually
      // goes out. Dropped records must never burn sequence numbers - holes in
      // the stream would hold the server's ack cursor forever.
      const seq = typeof rec.seq === "number" ? rec.seq : this.seq + 1;
      const frame = buildEventFrame(this.deps.runtimeId, seq, rec.ev, session);
      const text = encodeFrame(frame);
      if (frameByteLength(text) > this.maxFrameBytes) {
        buf.splice(idx, 1); // never re-send the identical oversized frame
        if (classOf(rec.ev.kind) === "canonical") {
          if (isSnapshot) {
            this.onOversizeSnapshot();
          } else {
            this.deps.setLastError(`canonical event exceeds max_frame_bytes; requesting resync`);
            this.needsSnapshot = true; // replaced by a snapshot
          }
        }
        continue;
      }
      if (typeof rec.seq !== "number") {
        rec.seq = seq;
        this.seq = seq;
      }
      this.rawSendRaw(text);
      sentAny = true;
      if (rec.ev.class !== "canonical") {
        // transient events need no replay: drop from buffer once written
        buf.splice(idx, 1);
        continue;
      }
      if (isSnapshot) {
        this.oversizeSnapshots = 0;
      }
      // Wait for the ack of the oldest un-acked canonical before sending
      // more canonicals, then keep scanning past it for transients.
      this.awaitingAck = true;
      idx++;
    }
    if (sentAny) this.updateSyncState();
    void this.maybeSendSnapshot("resync");
  }

  private snapshotBudgetBytes(): number {
    return Math.max(
      SNAPSHOT_MIN_BUDGET_BYTES,
      Math.floor(this.maxFrameBytes * this.snapshotBudgetFactor),
    );
  }

  /**
   * An oversized history.snapshot is bounded repair work, not a loop: each
   * oversize drop halves the build budget (the builder must respect it) and
   * after MAX_SNAPSHOT_OVERSIZE_ATTEMPTS we stop asking for snapshots until
   * the server requests one. This must never spin the host process.
   */
  private onOversizeSnapshot(): void {
    this.oversizeSnapshots++;
    if (this.oversizeSnapshots >= MAX_SNAPSHOT_OVERSIZE_ATTEMPTS) {
      this.needsSnapshot = false;
      this.deps.setLastError(
        `history.snapshot exceeded max_frame_bytes ${this.oversizeSnapshots} times; resync paused until next snapshot.request`,
      );
      return;
    }
    this.snapshotBudgetFactor = Math.max(
      SNAPSHOT_BUDGET_MIN_FACTOR,
      this.snapshotBudgetFactor / 2,
    );
    this.needsSnapshot = true;
    this.deps.setLastError(
      `history.snapshot exceeded max_frame_bytes; rebuilding within ${this.snapshotBudgetBytes()} bytes`,
    );
  }

  private async maybeSendSnapshot(reason: "gap" | "cold" | "resync"): Promise<void> {
    if (!this.legacySnapshotEnabled()) return;
    if (!this.alive() || !this.helloOk || this.snapshotInFlight) return;
    const resync = this.deps.outboxStats().resyncRequired;
    if (!this.needsSnapshot && !resync) return;
    this.snapshotInFlight = true;
    try {
      const payload = await this.deps.buildSnapshot!(reason, this.snapshotBudgetBytes());
      if (!this.alive()) return;
      this.snapshotInFlight = false;
      if (payload == null) return;
      this.needsSnapshot = false;
      this.deps.enqueueSnapshot?.(payload);
      this.pump();
    } catch (e) {
      this.snapshotInFlight = false;
      if (this.alive()) this.deps.setLastError(`snapshot build failed: ${(e as Error).message}`);
    }
  }

  private sendHeartbeat(): void {
    if (!this.alive() || !this.helloOk) return;
    const stats = this.deps.outboxStats();
    this.rawSend({
      v: PROTOCOL_VERSION as 1,
      type: "heartbeat" as const,
      runtime_id: this.deps.runtimeId,
      ts: Math.floor(this.deps.now() / 1000),
      busy: this.deps.isBusy(),
      outbox_events: stats.events + this.deps.sendBuffer.length,
      outbox_bytes: stats.bytes,
      dropped_intermediate: stats.droppedIntermediate,
    });
  }

  private startHeartbeat(): void {
    this.cancelHeartbeat();
    const tick = () => {
      if (!this.alive()) return;
      this.sendHeartbeat();
      this.heartbeatTimer = this.deps.setTimeout(tick, this.heartbeatMs);
    };
    this.heartbeatTimer = this.deps.setTimeout(tick, this.heartbeatMs);
  }

  private cancelHeartbeat(): void {
    if (this.heartbeatTimer) {
      this.heartbeatTimer.cancel();
      this.heartbeatTimer = null;
    }
    if (this.staleTimer) {
      this.staleTimer.cancel();
      this.staleTimer = null;
    }
  }

  private armStaleTimer(): void {
    if (this.staleTimer) this.staleTimer.cancel();
    this.staleTimer = this.deps.setTimeout(() => {
      if (!this.alive()) return;
      this.deps.setLastError("stale connection: no server frames within timeout");
      this.destroySocket();
      this.scheduleReconnect();
    }, this.heartbeatMs * 2.5 + 1000);
  }

  private onClose(ev: any): void {
    if (!this.alive()) return;
    const code = typeof ev === "object" && ev !== null ? Number((ev as any).code) || 1006 : 1006;
    this.helloOk = null;
    if (code === 4401 || code === 4403) {
      this.deps.setLastError(`server rejected credentials (close ${code})`);
      this.deps.onAuthFailure(code);
      this.deps.onState("error");
      this.closed = true;
      this.cancelTimers();
      return;
    }
    if (code === 4409) {
      this.deps.setLastError("connection replaced by newer runtime connection");
      // still reconnect: the newer connection is us after a reload; the server
      // bumps epochs, and our hello will simply take over again.
    } else if (code !== 1000 && code !== 1005) {
      // Surface abnormal closes (4008 policy/oversize, 1006 network drop, ...)
      // beyond the TUI: lifecycle republishes presence carrying this message.
      this.deps.setLastError(`connection closed (code ${code})`);
    }
    this.scheduleReconnect();
  }

  private updateSyncState(): void {
    if (!this.alive() || !this.helloOk) return;
    const stats = this.deps.outboxStats();
    const pending = this.bufferedCanonicals() + stats.events;
    this.deps.onState(pending > 0 ? "syncing" : "synced");
  }

  private bufferedCanonicals(): number {
    let n = 0;
    for (const r of this.deps.sendBuffer) if (r.ev.class === "canonical") n++;
    return n;
  }

  pendingCanonicalCount(): number {
    return this.bufferedCanonicals();
  }

  lastAckedSeq(): number {
    return this.lastSeq;
  }

  /** Send a raw object frame; false when the socket is not open. */
  sendRawFrame(frame: unknown): boolean {
    if (!this.ws) return false;
    try {
      this.ws.send(encodeFrame(frame));
      this.deps.onSend?.(frame);
      return true;
    } catch (e) {
      this.deps.setLastError(`send failed: ${(e as Error).message}`);
      return false;
    }
  }

  private rawSend(frame: unknown): void {
    if (!this.ws) return;
    try {
      this.ws.send(encodeFrame(frame));
      this.deps.onSend?.(frame);
    } catch (e) {
      this.deps.setLastError(`send failed: ${(e as Error).message}`);
    }
  }

  private rawSendRaw(text: string): void {
    const ws = this.ws;
    if (!ws) return;
    try {
      ws.send(text);
    } catch (e) {
      this.deps.setLastError(`send failed: ${(e as Error).message}`);
    }
  }
}
