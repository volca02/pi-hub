/**
 * Generation management + worker bootstrap (spec 5.4/5.5).
 *
 * Rules implemented here:
 *  - The extension factory registers handlers/commands only; workers start
 *    asynchronously from session_start.
 *  - Every async callback carries a generation token (`gen`); callbacks whose
 *    generation is obsolete return immediately.
 *  - We NEVER store pi's `ctx` for timers/sockets. Control ops that need ctx
 *    (abort/compact) use `getCurrentCtx()` - the most recently supplied live
 *    context (spec 5.5 "current supplied context"), used immediately and
 *    gen-guarded, inside try/catch (see dispatch.ts for the full rationale).
 *  - `pi` itself is stored per generation: it is the API object bound to the
 *    current runtime instance (sendUserMessage/setThinkingLevel are safe).
 *  - session_shutdown bumps the generation, closes the socket, clears timers
 *    and clears the footer. Cleanup is idempotent.
 */

import { loadConfig, type LoadedConfig } from "./config.ts";
import { ConnectionWorker, type TickHandle, type WebSocketFactory } from "./connection.ts";
import { Outbox, type OutboxRecord } from "./outbox.ts";
import { buildSnapshot } from "./events.ts";
import { CommandExecutor, Dispatch } from "./dispatch.ts";
import { classOf, frameByteLength } from "./protocol.ts";
import type {
  CommandExecuteFrame,
  CommandStatusValue,
  HistoryMessage,
  OutboxEvent,
  SessionMetaFrame,
} from "./protocol.ts";
import { StatusStore } from "./status.ts";
import type { ExtensionAPIT, ExtensionContextT, SessionEntryT } from "./pi-shim.js";

export interface PlainSession {
  native_id: string;
  path?: string;
  name?: string;
  cwd: string;
}

export interface LifecycleCounters {
  reconnects: number;
  handshakes: number;
  commands_received: number;
  commands_accepted: number;
  commands_rejected: number;
}

export interface LifecycleDeps {
  status: StatusStore;
  piVersion: string;
  /** Injectable WebSocket factory (tests inject a fake). */
  wsFactory?: WebSocketFactory;
  now?: () => number;
  log?: (msg: string) => void;
}

export class Lifecycle {
  gen = 0;
  readonly runtimeId: string;
  readonly outbox = new Outbox();
  readonly sendBuffer: OutboxRecord[] = [];
  readonly dispatch = new Dispatch();
  readonly counters: LifecycleCounters = {
    reconnects: 0,
    handshakes: 0,
    commands_received: 0,
    commands_accepted: 0,
    commands_rejected: 0,
  };
  lastError: string | null = null;
  connectedSince: number | null = null;
  /** Highest seq of a canonical event written to the socket but not yet
   * acknowledged. Reset on each new generation (worker restart). */
  lastUnackedSent = 0;
  config: LoadedConfig | null = null;
  disabled = false;

  private worker: ConnectionWorker | null = null;
  /** Most recently supplied live context (spec 5.5 "current supplied context").
   * Refreshed on EVERY event/command; used only immediately, gen-guarded and
   * inside try/catch. Never used from timers or socket callbacks. */
  private currentCtx: ExtensionContextT | null = null;
  private session: PlainSession | null = null;
  private sessionManagerRef: { getBranch: (fromId?: string) => SessionEntryT[] } | null = null;
  private busy = false;
  private model: string | undefined;
  private thinkingLevel: string | undefined;
  private pi: ExtensionAPIT | null = null;
  private readonly nowFn: () => number;
  private readonly logf: (msg: string) => void;

  private deps: LifecycleDeps;

  constructor(deps: LifecycleDeps) {
    this.deps = deps;
    this.runtimeId = "rt_" + randomHex(24);
    this.nowFn = deps.now ?? (() => Date.now());
    this.logf = deps.log ?? (() => {});
  }

  get status(): StatusStore {
    return this.deps.status;
  }

  // -------------------------------------------------------------------------
  // generation management
  // -------------------------------------------------------------------------

  /** session_start: bump generation, capture plain snapshots, start worker async. */
  onSessionStart(pi: ExtensionAPIT, ctx: ExtensionContextT): void {
    this.teardown("session_start replacement");
    this.gen++;
    this.lastUnackedSent = 0;
    const gen = this.gen;
    this.pi = pi;
    this.currentCtx = ctx;
    this.captureContext(ctx);
    // Bind the session manager right here: snapshot building depends on it,
    // and we must not rely on the event-handler layer calling
    // bindSessionManager as a separate step after this method.
    try {
      this.bindSessionManager(ctx.sessionManager, ctx.model?.id, ctx.thinkingLevel);
    } catch {
      /* context shape guard: snapshots stay unavailable, everything else works */
    }
    this.refreshConfig();
    // Start asynchronously - never block the handler on the network.
    queueMicrotask(() => {
      if (this.gen !== gen) return;
      this.startWorker(gen);
    });
  }

  /** session_shutdown: invalidate gen, close socket, clear timers + footer. */
  onSessionShutdown(): void {
    this.teardown("session_shutdown");
    this.gen++;
    this.pi = null;
    this.currentCtx = null;
    this.sessionManagerRef = null;
    this.session = null;
    try {
      this.status.clear();
    } catch {
      /* ignore */
    }
  }

  getCurrentCtx(): ExtensionContextT | null {
    return this.currentCtx;
  }

  isBusy(): boolean {
    return this.busy;
  }

  /** Tag the next user message as the echo of a remote command. */
  markRemotePrompt(commandId: string): void {
    pendingRemotePromptCmd = commandId;
  }

  /** Refresh the plain session snapshot + render context from a live ctx. */
  captureContext(ctx: ExtensionContextT): void {
    this.currentCtx = ctx;
    try {
      const sm = ctx.sessionManager;
      this.session = {
        native_id: String(sm.getSessionId() ?? ""),
        path: sm.getSessionFile() ?? undefined,
        name: sm.getSessionName() ?? undefined,
        cwd: sm.getCwd() ?? ctx.cwd ?? "",
      };
      this.status.bindRenderContext({ setStatus: (k, t) => ctx.ui.setStatus(k, t) });
    } catch (e) {
      this.setLastError(`captureContext failed: ${(e as Error).message}`);
    }
  }

  /** Called from event handlers with the ctx.sessionManager of that generation. */
  bindSessionManager(
    sm: { getBranch: (fromId?: string) => SessionEntryT[] },
    model?: string,
    thinkingLevel?: string,
  ): void {
    this.sessionManagerRef = sm;
    if (model !== undefined) this.model = model;
    if (thinkingLevel !== undefined) this.thinkingLevel = thinkingLevel;
  }

  private teardown(reason: string): void {
    const w = this.worker;
    this.worker = null;
    if (w) {
      try {
        w.close(reason);
      } catch {
        /* idempotent */
      }
    }
    this.sendBuffer.length = 0;
    this.connectedSince = null;
  }

  // -------------------------------------------------------------------------
  // config
  // -------------------------------------------------------------------------

  refreshConfig(): LoadedConfig {
    let cfg: LoadedConfig;
    try {
      cfg = loadConfig();
    } catch (e) {
      cfg = {
        dir: "",
        configPath: "",
        credentialsPath: "",
        config: null,
        credentials: null,
        usable: false,
        configError: (e as Error).message,
      };
    }
    this.config = cfg;
    const missing = !cfg.config && !cfg.configError && !cfg.credentials && !cfg.credentialsError;
    this.status.setNotConfigured(missing);
    this.status.setConfigError(Boolean(cfg.configError) || Boolean(cfg.credentialsError));
    return cfg;
  }

  setDisabled(v: boolean): void {
    this.disabled = v;
    this.status.setDisabled(v);
    if (v) this.teardown("disabled");
  }

  /** /hub-setup or /hub-reconnect: re-read config and (re)start the worker. */
  reconnect(pi: ExtensionAPIT | null): void {
    if (pi) this.pi = pi;
    this.refreshConfig();
    if (this.disabled) return;
    const gen = this.gen;
    this.teardown("reconnect");
    queueMicrotask(() => {
      if (this.gen !== gen) return;
      this.startWorker(gen);
    });
  }

  capabilities(): string[] {
    // new_session / switch_session are NOT advertised: pi exposes newSession /
    // switchSession only on ExtensionCommandContext (command handlers), which
    // the WS worker cannot obtain. set_model needs a Model object from the
    // model registry, which we do not capture. See docs/internal-contract.md.
    return ["prompt", "interrupt", "compact", "set_thinking"];
  }

  // -------------------------------------------------------------------------
  // worker
  // -------------------------------------------------------------------------

  private startWorker(gen: number): void {
    if (this.gen !== gen || this.worker || this.disabled) return;
    const cfg = this.config ?? this.refreshConfig();
    if (!cfg.usable || !cfg.wsUrl || !cfg.credentials) return; // status already not_configured/error
    const wsFactory = this.deps.wsFactory ?? defaultWsFactory();
    if (!wsFactory) {
      this.setLastError("no WebSocket implementation available (need Node >= 22 globalThis.WebSocket)");
      this.status.setWorkerState("error");
      return;
    }
    const worker = new ConnectionWorker({
      wsUrl: cfg.wsUrl,
      token: cfg.credentials.token,
      runtimeId: this.runtimeId,
      gen,
      currentGen: () => this.gen,
      machineName: process.env.PI_HUB_MACHINE || hostname(),
      piVersion: this.deps.piVersion || "unknown",
      capabilities: this.capabilities(),
      getActiveSession: () => this.activeSessionFrame(),
      isBusy: () => this.busy,
      outboxStats: () => ({
        events: this.outbox.size,
        bytes: this.outbox.byteSize,
        droppedIntermediate: this.outbox.droppedIntermediate,
        resyncRequired: this.outbox.resyncRequired,
      }),
      sendBuffer: this.sendBuffer,
      pumpOutbox: () => this.outbox.drain(this.sendBuffer, 256, 512 * 1024),
      buildSnapshot: async (reason, maxBytes) => this.buildSnapshot(reason, maxBytes),
      enqueueSnapshot: (payload: unknown) => {
        // The snapshot is the repair path for a held server cursor: it goes to
        // the FRONT of the send buffer so it can pass a stalled canonical
        // (via the outbox it would queue behind the very record that is stuck).
        const ev: OutboxEvent = {
          kind: "history.snapshot",
          class: "canonical",
          payload: (payload ?? { messages: [] }) as Record<string, unknown>,
        };
        let bytes: number;
        try {
          bytes = frameByteLength(JSON.stringify(ev));
        } catch {
          return; // non-serializable: drop defensively, resync stays armed
        }
        this.sendBuffer.unshift({ ev, bytes });
        this.outbox.markResyncHandled();
        this.updatePending();
      },
      onCommand: (frame) => {
        if (this.gen !== gen) return;
        void this.handleCommand(frame);
      },
      onState: (s) => {
        if (this.gen !== gen) return;
        this.status.setWorkerState(s);
        this.updatePending();
        if (s === "synced" && this.lastError && CONN_ERROR_RE.test(this.lastError)) {
          // A connection-class error healed itself: clear it everywhere.
          this.lastError = "";
          this.publishPresence();
        }
      },
      onAuthFailure: () => {
        /* worker stopped itself; /hub-setup or /hub-reconnect restarts it */
      },
      lastSeqSent: () => this.lastUnackedSent,
      setLastError: (m) => {
        if (this.gen !== gen) return;
        this.setLastError(m);
      },
      setConnectedSince: (ms) => {
        if (this.gen !== gen) return;
        this.connectedSince = ms;
        if (ms !== null) this.counters.handshakes++;
      },
      log: this.logf,
      setTimeout: (fn, ms) => {
        const t = setTimeout(fn, ms);
        const u = t as unknown as { unref?: () => void };
        if (typeof u.unref === "function") u.unref();
        return { cancel: () => clearTimeout(t) } satisfies TickHandle;
      },
      now: this.nowFn,
      wsFactory,
      onSend: (frame) => {
        // Only a canonical event that actually left the socket counts as
        // "awaiting confirmation"; transient frames need no tracking.
        const f = frame as { type?: string; seq?: number; event?: { kind?: string } };
        if (f && f.type === "event" && typeof f.seq === "number" && f.event?.kind) {
          try {
            if (classOf(f.event.kind as never) === "canonical") this.lastUnackedSent = Math.max(this.lastUnackedSent, f.seq);
          } catch {
            /* unknown kind: not canonical-durable, ignore */
          }
        }
      },
    });
    this.worker = worker;
    this.counters.reconnects++;
    try {
      worker.start();
    } catch (e) {
      this.setLastError(`worker start failed: ${(e as Error).message}`);
    }
  }

  /**
   * Build a history snapshot via the session manager bound in this generation.
   * The payload is guaranteed to serialize within `maxBytes`: the builder caps
   * every field by the budget, and we then drop oldest messages (keeping the
   * most recent tail) until the serialization fits. A snapshot that cannot
   * ever fit one frame must never be produced - the worker treats oversized
   * frames as a resync signal, and an unshrinkable payload would be a loop.
   */
  private async buildSnapshot(reason: "gap" | "cold" | "resync", maxBytes: number): Promise<unknown | null> {
    void reason;
    const sm = this.sessionManagerRef;
    if (!sm) {
      this.setLastError("snapshot requested but no session manager bound");
      return null;
    }
    const budget = Math.max(1024, Math.floor(maxBytes));
    try {
      const snap = buildSnapshot(sm, this.model, this.thinkingLevel, budget);
      let messages: HistoryMessage[] = snap.messages;
      for (;;) {
        const payload = messages === snap.messages ? snap : { ...snap, messages };
        let size: number;
        try {
          size = frameByteLength(JSON.stringify(payload));
        } catch {
          return { messages: [] };
        }
        if (size <= budget || messages.length === 0) return payload;
        const drop = Math.max(1, Math.floor(messages.length / 4));
        messages = messages.slice(drop);
      }
    } catch (e) {
      this.setLastError(`snapshot: ${(e as Error).message}`);
      return null;
    }
  }

  // -------------------------------------------------------------------------
  // events funnel (normalization lives in events.ts; this keeps state coherent)
  // -------------------------------------------------------------------------

  enqueue(kind: Parameters<Outbox["tryEnqueue"]>[0], payload: Record<string, unknown>): boolean {
    try {
      const ok = this.outbox.tryEnqueue(kind, payload);
      this.updatePending();
      if (this.outbox.resyncRequired && this.worker) this.worker.requestSnapshot("resync");
      if (this.worker) {
        // Streaming deltas/tool updates are flushed on a small batch window so
        // the outbox coalescer can merge them: one frame + one server row per
        // burst instead of per token. Canonical/presence still flush at once
        // (and their kick carries any pending batch along).
        if (BATCHED_TRANSIENT_KINDS.has(kind)) this.worker.kickSoon(TRANSIENT_BATCH_MS);
        else this.worker.kick();
      }
      return ok;
    } catch {
      return false; // a normalize/enqueue throw must never propagate into pi
    }
  }

  setBusy(busy: boolean): void {
    if (this.busy === busy) return;
    this.busy = busy;
    this.publishPresence();
  }

  /**
   * Publish agent.state presence, carrying the current error text when set.
   * This is how connection faults reach the server/web view: a client whose
   * socket keeps dying used to be invisible outside its own TUI.
   */
  private publishPresence(): void {
    const payload: Record<string, unknown> = { busy: this.busy };
    if (this.lastError) payload.err = this.lastError;
    this.enqueue("agent.state", payload);
  }

  setSessionMeta(meta: {
    name?: string;
    model?: string;
    thinking_level?: string;
    context_used?: number;
    context_max?: number;
  }): void {
    if (meta.model !== undefined) this.model = meta.model;
    if (meta.thinking_level !== undefined) this.thinkingLevel = meta.thinking_level;
    this.enqueue("session.meta", meta as Record<string, unknown>);
  }

  private activeSessionFrame(): SessionMetaFrame | null {
    if (!this.session || !this.session.native_id) return null;
    const f: SessionMetaFrame = {
      native_id: this.session.native_id,
      path: this.session.path,
      name: this.session.name,
      cwd: this.session.cwd,
    };
    if (this.model !== undefined) f.model = this.model;
    if (this.thinkingLevel !== undefined) f.thinking_level = this.thinkingLevel;
    return f;
  }

  private updatePending(): void {
    const pending = this.outbox.size + this.sendBuffer.filter((r) => r.ev.class === "canonical").length;
    this.status.setPending(pending, this.outbox.byteSize);
    const degraded = this.outbox.resyncRequired || this.outbox.droppedIntermediate > 0 || this.outbox.size > 8000;
    this.status.setDegraded(degraded);
  }

  // -------------------------------------------------------------------------
  // commands
  // -------------------------------------------------------------------------

  private async handleCommand(frame: CommandExecuteFrame): Promise<void> {
    this.counters.commands_received++;
    const sendStatus = (_cmd: string, status: CommandStatusValue, error: string | null) => {
      this.sendStatus(frame.command_id, status, error);
    };
    const verdict = this.dispatch.validate(frame, {
      runtimeId: this.runtimeId,
      nativeSessionId: this.session?.native_id ?? "",
      capabilities: this.capabilities(),
    });
    if (!verdict.ok) {
      this.counters.commands_rejected++;
      sendStatus(frame.command_id, "failed", verdict.reason);
      return;
    }
    this.counters.commands_accepted++;
    const executor = new CommandExecutor({ pi: this.pi, lifecycle: this, sendStatus });
    try {
      await executor.execute(frame);
    } catch (e) {
      sendStatus(frame.command_id, "failed", (e as Error).message);
    }
  }

  sendStatus(commandId: string, status: CommandStatusValue, error: string | null): void {
    if (this.worker) {
      this.worker.sendRawFrame({
        v: 1,
        type: "command.status",
        runtime_id: this.runtimeId,
        command_id: commandId,
        status,
        error,
      });
      return;
    }
    // Not connected: nothing to report to; the server requeues the command.
  }

  // -------------------------------------------------------------------------
  // misc
  // -------------------------------------------------------------------------

  setLastError(msg: string): void {
    this.lastError = `${this.nowFn()}: ${msg}`;
    this.logf(msg);
    // Best effort: while the transport is down this just queues presence
    // (latest-wins), delivered on the next successful connect.
    this.publishPresence();
  }

  /** Full plain snapshot for /hub-doctor. Contains no secrets. */
  doctorSnapshot(): Record<string, unknown> {
    const cfg = this.config;
    return {
      extension_version: "0.1.0",
      pi_version: this.deps.piVersion,
      runtime_id: this.runtimeId,
      gen: this.gen,
      disabled: this.disabled,
      configured: Boolean(cfg?.usable),
      endpoint: cfg?.config?.endpoint ?? null,
      credentials: cfg?.credentials ? "present (redacted)" : "missing",
      config_error: cfg?.configError ?? null,
      credentials_error: cfg?.credentialsError ?? null,
      session: this.session ? { ...this.session } : null,
      busy: this.busy,
      model: this.model ?? null,
      thinking_level: this.thinkingLevel ?? null,
      connected_since_ms: this.connectedSince,
      last_unacked_sent: this.lastUnackedSent,
      outbox: { ...this.outbox.counters(), records: this.outbox.size, bytes: this.outbox.byteSize },
      send_buffer: this.sendBuffer.length,
      status: this.status.snapshot(),
      counters: { ...this.counters },
      last_error: this.lastError,
    };
  }
}

const TRANSIENT_BATCH_MS = 150;
const BATCHED_TRANSIENT_KINDS = new Set(["message.delta", "tool.update"]);

// Transport-class failures that self-heal once the worker reports "synced".
const CONN_ERROR_RE = /^(\d+:\s*)?(connection closed|send failed|stale connection|websocket create failed|no WebSocket|connection replaced)/;

/** command id of the remote prompt whose user message is about to be echoed */
let pendingRemotePromptCmd: string | null = null;

export function takePendingRemotePromptCmd(): string | null {
  const v = pendingRemotePromptCmd;
  pendingRemotePromptCmd = null;
  return v;
}

function randomHex(n: number): string {
  const bytes = new Uint8Array(n / 2);
  try {
    globalThis.crypto.getRandomValues(bytes);
  } catch {
    for (let i = 0; i < bytes.length; i++) bytes[i] = Math.floor(Math.random() * 256);
  }
  let out = "";
  for (const b of bytes) out += b.toString(16).padStart(2, "0");
  return out;
}

function hostname(): string {
  try {
    const req = (globalThis as { require?: (m: string) => any }).require;
    if (req) {
      const os = req("node:os");
      const h = typeof os?.hostname === "function" ? String(os.hostname()) : "";
      if (h) return h;
    }
  } catch {
    /* fall through to env */
  }
  try {
    const bun = (globalThis as { Bun?: { hostname?: string } }).Bun;
    if (bun?.hostname) return bun.hostname;
  } catch {
    /* fall through to env */
  }
  try {
    const env = typeof process !== "undefined" ? process.env?.HOSTNAME : undefined;
    if (env) return env;
  } catch {
    /* environment below us */
  }
  return "unknown";
}

/** Feature-detect a WebSocket implementation (Node >= 22 exposes globalThis.WebSocket). */
export function defaultWsFactory(): WebSocketFactory | undefined {
  const WS = (globalThis as { WebSocket?: any }).WebSocket;
  if (typeof WS === "function") {
    return (url, opts) =>
      new WS(url, { headers: opts.headers } as any) as unknown as import("./connection.ts").WebSocketLike;
  }
  // No 'ws' runtime dependency is added; we only feature-detect.
  return undefined;
}
