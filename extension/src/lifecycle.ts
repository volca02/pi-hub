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

import { createHash } from "node:crypto";
import { hostname as osHostname } from "node:os";
import { loadConfig, type LoadedConfig } from "./config.ts";
import { ConnectionWorker, type TickHandle, type WebSocketFactory } from "./connection.ts";
import { Outbox, type OutboxRecord } from "./outbox.ts";
import { ChainIndex, type ChainEntryOut } from "./chain.ts";
import { CommandExecutor, Dispatch } from "./dispatch.ts";
import { classOf, frameByteLength, type ChainCheckFrame } from "./protocol.ts";
import type {
  CommandExecuteFrame,
  CommandStatusValue,
  SessionMetaFrame,
} from "./protocol.ts";
import { StatusStore } from "./status.ts";
import type { ExtensionAPIT, ExtensionContextT, SessionEntryT, SessionStartEventT } from "./pi-shim.js";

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
  /** installed bundle digest, e.g. "bundle a1b2c3d4e5f6" */
  extVersion?: string;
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
  private continuedFromPath?: string;
  private session: PlainSession | null = null;
  private sessionManagerRef: { getBranch: (fromId?: string) => SessionEntryT[] } | null = null;
  private busy = false;
  /* The queue mirror: pi's input-event hook sees EVERY prompt (console, hub,
   * template) before delivery, and pi's queue_update event never reaches
   * extension runners (agent-session only _emits it to TUI/JSON listeners).
   * So we mirror adds here, remove entries when their user-message echo
   * arrives, and reconcile against ctx.hasPendingMessages() while busy.
   * publishQueue() stamps the whole mirror as a digest-keyed snapshot; the
   * hub applies snapshots wholesale - no inferred queues on the server. */
  private queueMirror: { steering: string[]; followUp: string[] } = { steering: [], followUp: [] };
  private queueWatchTimer: ReturnType<typeof setTimeout> | null = null;
  private queuePlaceholder = false;
  private lastWorkerState = "";
  private commandsDigest: string | null = null;
  private queueDigest: string | null = null;
  private queueSteering: string[] = [];
  private queueFollow: string[] = [];
  private model: string | undefined;
  private thinkingLevel: string | undefined;
  private pi: ExtensionAPIT | null = null;
  // ---- chain sync state (docs/sync-diff-design.md) ----
  private chainIndex: ChainIndex | null = null;
  /** native_id -> last known server ref (from check/ack, or assumed from the
   * hello advertisement when the server stayed silent). */
  private serverTips = new Map<string, string | null>();
  private chainQueue: { base: string | null; entries: ChainEntryOut[] }[] = [];
  private chainRetries = 0;
  private haveRounds = 0;
  private reconcileTimer: TickHandle | null = null;
  private presenceStamp = 0;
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

  /** True between (lazy) start and session_shutdown. */
  get hasSession(): boolean {
    return this.sessionLive;
  }
  private sessionLive = false;

  /** session_start: bump generation, capture plain snapshots, start worker async. */
  onSessionStart(pi: ExtensionAPIT, ctx: ExtensionContextT, event?: SessionStartEventT): void {
    this.teardown("session_start replacement");
    // A resume/fork names the file it continues; the hello that follows lets
    // the hub fold the predecessor row out of the live list immediately.
    this.continuedFromPath =
      event && (event.reason === "resume" || event.reason === "fork")
        ? event.previousSessionFile
        : undefined;
    this.sessionLive = true;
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
    this.refreshChainIndex();
    // Start asynchronously - never block the handler on the network.
    queueMicrotask(() => {
      if (this.gen !== gen) return;
      this.startWorker(gen);
    });
  }

  /** session_shutdown: invalidate gen, close socket, clear timers + footer. */
  onSessionShutdown(): void {
    this.teardown("session_shutdown");
    this.sessionLive = false;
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

  /**
   * Stamp pi's authoritative queue snapshot (from pi's queue_update events).
   * Deduped on the digest: only real state changes hit the wire; a reconnect
   * forces one re-stamp so a web reload or hub restart self-heals.
   */
  publishQueue(steering: readonly string[], followUp: readonly string[]): void {
    const st = steering.map(String);
    const fu = followUp.map(String);
    const digest =
      st.length === 0 && fu.length === 0
        ? null // no follow-up: the hash of "nothing queued" is null
        : createHash("sha256").update(JSON.stringify([st, fu])).digest("hex").slice(0, 16);
    const same = digest === this.queueDigest &&
      JSON.stringify([st, fu]) === JSON.stringify([this.queueSteering, this.queueFollow]);
    if (same) return;
    this.queueDigest = digest;
    this.queueSteering = st;
    this.queueFollow = fu;
    this.enqueue("agent.queue", { digest, steering: st, follow_up: fu, api: 1 });
  }

  /**
   * Stamp pi's accessible slash-command registry (pi.getCommands(): extension
   * commands, prompt templates, skills - what `\name` can actually run).
   * Deduped on a digest; reconnects force a re-stamp like the queue.
   */
  publishCommands(commands: Array<{ name: string; description?: string; source?: string }>): void {
    const items = commands
      .map((c) => ({
        name: String(c.name),
        ...(c.description ? { description: String(c.description).slice(0, 200) } : {}),
        ...(c.source ? { source: String(c.source) } : {}),
      }))
      .sort((a, b) => a.name.localeCompare(b.name));
    const digest = createHash("sha256").update(JSON.stringify(items)).digest("hex").slice(0, 16);
    if (digest === this.commandsDigest) return;
    this.commandsDigest = digest;
    this.enqueue("agent.commands", { digest, commands: items, api: 1 });
  }

  /** After a reconnect the hub may have missed stamps: resend the snapshot. */
  repostQueue(): void {
    this.queueDigest = null; // defeat the dedupe
    this.publishQueue(this.queueSteering, this.queueFollow);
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
      // bug82: pi emits no event when the thinking level (or model) moves -
      // the TUI selector changes state the hub would never learn about.
      // Every ctx we capture carries pi's real values, so a difference from
      // the last reported one announces itself exactly once, here.
      if (this.session.native_id) {
        const lvl = (ctx as { thinkingLevel?: unknown }).thinkingLevel;
        if (typeof lvl === "string" && lvl !== this.thinkingLevel) {
          this.setSessionMeta({ thinking_level: lvl });
        }
        const mid = ctx.model?.id;
        if (typeof mid === "string" && mid !== this.model) {
          this.setSessionMeta({ model: mid });
        }
      }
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
    // In-flight chain chunks die with the worker: the next hello re-drives
    // negotiation from the ref advertisement.
    this.chainQueue = [];
    this.chainRetries = 0;
    this.haveRounds = 0;
    if (this.reconcileTimer) {
      this.reconcileTimer.cancel();
      this.reconcileTimer = null;
    }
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
      extVersion: this.deps.extVersion ?? "dev",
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
      // Chain runtime: no snapshot builder -> every legacy snapshot path in
      // the worker is inert; durability lives in the entry chain.
      helloRefs: () => this.helloRefs(),
      onChain: (frame) => {
        if (this.gen !== gen) return;
        this.onChainFrame(frame as ChainCheckFrame | { type: "chain.ack" | "chain.reject"; native_id: string; server_tip: string | null; tip?: string; reason?: string });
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
        if (s === "synced" && this.lastWorkerState !== "synced" && this.lastWorkerState !== "syncing") {
            this.publishPresence(); // fresh connection edge: server restarts zero all busy gauges
            this.repostQueue(); // fresh connection edge: hub may have missed stamps
          this.syncCommands();
          this.onSynced?.();
        }
        this.lastWorkerState = s;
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

  // -------------------------------------------------------------------------
  // chain sync (docs/sync-diff-design.md): refs, negotiation, fast-forward push
  // -------------------------------------------------------------------------

  /** Rebuild the plain chain index from the bound session manager. Bounded:
   * one getBranch() walk per call, pure mapping, never async. */
  private refreshChainIndex(): void {
    try {
      const sm = this.sessionManagerRef;
      if (!sm) {
        this.chainIndex = null;
        return;
      }
      this.chainIndex = ChainIndex.fromBranch(sm.getBranch());
    } catch {
      this.chainIndex = null;
    }
  }

  /** Ref advertisement for hello. Also seeds the assumed server ref: a
   * connected server that does not answer with chain.check agrees. */
  private helloRefs(): import("./protocol.ts").ChainRefFrame[] | null {
    const native = this.session?.native_id;
    if (!native) return null;
    if (!this.chainIndex) this.refreshChainIndex();
    const tip = this.chainIndex?.tip ?? null;
    const count = this.chainIndex?.count ?? 0;
    if (!this.serverTips.has(native)) this.serverTips.set(native, tip);
    return [{ native_id: native, tip, count }];
  }

  /** Debounced reconcile trigger (agent_end, compaction, outbox pressure). */
  reconcileChain(reason: string): void {
    if (this.reconcileTimer) return; // coalesce bursts
    const gen = this.gen;
    this.reconcileTimer = {
      cancel: () => clearTimeout(this.reconcileTimerId),
    };
    this.reconcileTimerId = setTimeout(() => {
      this.reconcileTimerId = undefined;
      this.reconcileTimer = null;
      if (this.gen !== gen) return;
      this.doReconcile(reason);
    }, 400);
    if (typeof (this.reconcileTimerId as unknown as { unref?: () => void }).unref === "function") {
      (this.reconcileTimerId as unknown as { unref: () => void }).unref();
    }
  }
  private reconcileTimerId: ReturnType<typeof setTimeout> | undefined;

  private doReconcile(reason: string): void {
    void reason;
    this.refreshChainIndex();
    const native = this.session?.native_id;
    const idx = this.chainIndex;
    if (!native || !idx || !this.worker) return;
    if (this.chainQueue.length > 0) return; // flush continues on its own acks
    const st = this.serverTips.get(native);
    if (st === undefined) return; // no negotiation baseline yet; hello will drive it
    if (st === idx.tip) return; // in sync
    this.negotiate(native, st, idx);
  }

  /** Decide what to push for (server_tip, local tip), walking parents when
   * the server's tip is not in our chain (git's have-list negotiation). */
  private negotiate(native: string, serverTip: string | null, idx: ChainIndex): void {
    const range = idx.rangeAfter(serverTip);
    if (range !== null) {
      this.haveRounds = 0;
      this.startPush(native, serverTip, range);
      return;
    }
    // Server holds a commit we do not have (foreign runtime wrote it, or a
    // pre-chain generation): answer with our tip-first have list and let the
    // server name the deepest shared entry. Bounded rounds, then full push.
    if (serverTip !== null && this.haveRounds < 2) {
      this.haveRounds++;
      const sent = this.worker?.sendRawFrame({
        v: 1,
        type: "chain.have",
        runtime_id: this.runtimeId,
        native_id: native,
        ids: idx.haveWalk(64),
      });
      if (!sent) this.chainQueue = [];
      return;
    }
    this.haveRounds = 0;
    const all = idx.rangeAfter(null);
    if (all) this.startPush(native, null, all);
  }

  private startPush(native: string, base: string | null, range: ChainEntryOut[]): void {
    if (range.length === 0) {
      // In sync after negotiation (server ahead only in ids we lack -> a
      // check with our own tip): nothing to send.
      return;
    }
    const frameBudget = this.worker?.frameBudget ?? 262144;
    // Keep the envelope headroom (envelope + session meta + escaping) and
    // never exceed what the server frame check will accept.
    const budget = Math.max(
      1024,
      Math.min(Math.floor(frameBudget * 0.8), Math.floor(frameBudget * 0.6) - 512),
    );
    const chunks = ChainIndex.chunk(range, budget);
    this.chainQueue = [];
    let curBase = base;
    for (const c of chunks) {
      this.chainQueue.push({ base: curBase, entries: c });
      curBase = c[c.length - 1].entry_id;
    }
    this.flushChain();
  }

  private flushChain(): void {
    const head = this.chainQueue[0];
    const native = this.session?.native_id;
    if (!head || !native || !this.worker) return;
    const ok = this.worker.sendRawFrame({
      v: 1,
      type: "chain.push",
      runtime_id: this.runtimeId,
      native_id: native,
      base: head.base,
      entries: head.entries,
    });
    if (!ok) {
      // Not connected: drop the queue; the next hello advertisement re-drives
      // negotiation with a fresh ref. No timer loops, no replay buffers.
      this.chainQueue = [];
    }
  }

  onChainFrame(
    f:
      | ChainCheckFrame
      | { type: "chain.ack"; native_id: string; server_tip?: string | null; tip?: string | null }
      | { type: "chain.reject"; native_id: string; server_tip: string | null; reason?: string },
  ): void {
    const native = this.session?.native_id;
    if (!native || f.native_id !== native) return; // stale or another session
    if (f.type === "chain.check") {
      this.serverTips.set(native, f.server_tip ?? null);
      this.chainQueue = [];
      this.chainRetries = 0;
      if (!this.chainIndex) this.refreshChainIndex();
      const idx = this.chainIndex;
      if (!idx) return;
      if (!f.force && (f.server_tip ?? null) === idx.tip) return; // already synced
      this.negotiate(native, f.server_tip ?? null, idx);
      return;
    }
    if (f.type === "chain.ack") {
      this.serverTips.set(native, f.tip ?? null);
      this.chainQueue.shift();
      this.chainRetries = 0;
      this.haveRounds = 0;
      if (this.chainQueue.length > 0) this.flushChain();
      return;
    }
    // reject
    this.chainQueue = [];
    this.serverTips.set(native, f.server_tip ?? null);
    this.chainRetries++;
    if (this.chainRetries > 4) {
      this.setLastError(`chain sync paused after repeated rejects (${f.reason ?? "?"})`);
      return;
    }
    if (!this.chainIndex) this.refreshChainIndex();
    const idx = this.chainIndex;
    if (idx) this.negotiate(native, f.server_tip ?? null, idx);
  }

  /** Plain chain summary for /hub-doctor. */
  chainSummary(): Record<string, unknown> {
    const native = this.session?.native_id ?? null;
    return {
      native_id: native,
      local_tip: this.chainIndex?.tip ?? null,
      local_count: this.chainIndex?.count ?? 0,
      server_tip: native ? (this.serverTips.get(native) ?? "unknown") : null,
      queued_chunks: this.chainQueue.length,
      retries: this.chainRetries,
    };
  }

  // -------------------------------------------------------------------------
  // events funnel (normalization lives in events.ts; this keeps state coherent)
  // -------------------------------------------------------------------------

  enqueue(kind: Parameters<Outbox["tryEnqueue"]>[0], payload: Record<string, unknown>): boolean {
    try {
      const ok = this.outbox.tryEnqueue(kind, payload);
      this.updatePending();
      if (this.outbox.resyncRequired) {
        // Lost canonical live events are harmless for the transcript (the
        // chain row is the durable copy): recover by re-reconciling the ref.
        this.outbox.markResyncHandled();
        this.reconcileChain("outbox");
      }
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

  /** Set by registerEventHandlers: pulls pi.getCommands() and stamps it. */
  syncCommands: () => void = () => {};

  /** Fresh-connection edge hook (index wires extension self-update here). */
  onSynced?: () => void;

  setBusy(busy: boolean): void {
    if (this.busy === busy) return;
    this.busy = busy;
    this.publishPresence();
    if (busy) {
      this.startQueueWatch();
    } else {
      // Idle means pi's queue is drained (pi loops follow-ups before it
      // settles), so the mirror is empty by definition.
      this.stopQueueWatch();
      if (this.queueMirror.steering.length || this.queueMirror.followUp.length || this.queuePlaceholder) {
        this.queueMirror = { steering: [], followUp: [] };
        this.queuePlaceholder = false;
        this.publishQueue([], []);
      }
    }
  }

  /**
   * A prompt arrived while the agent was mid-turn: pi queued it (steer =
   * injected at the next tool boundary, followUp = after the turn). Seen via
   * pi.on("input"), so this covers console-typed and hub-delivered prompts.
   */
  noteQueued(text: string, behavior: "steer" | "followUp"): void {
    const t = String(text ?? "").trim();
    if (!t) return;
    this.queueMirror[behavior === "steer" ? "steering" : "followUp"].push(t);
    this.queuePlaceholder = false;
    this.publishQueue(this.queueMirror.steering, this.queueMirror.followUp);
    this.startQueueWatch();
  }

  /** A user message is being delivered: it consumed its mirror entry. */
  consumeQueuedByEcho(text: string): void {
    const t = String(text ?? "").trim();
    if (!t) return;
    const key = (x: string) => x.slice(0, 120).replace(/\s+/g, " ");
    const want = key(t);
    for (const bucket of ["steering", "followUp"] as const) {
      const at = this.queueMirror[bucket].findIndex((x) => key(x) === want);
      if (at >= 0) {
        this.queueMirror[bucket].splice(at, 1);
        this.publishQueue(this.queueMirror.steering, this.queueMirror.followUp);
        return;
      }
    }
  }

  /**
   * Re-align the mirror with pi. pi queues TUI input typed during compaction
   * without the input event, so a pending queue with an empty mirror still
   * gets a placeholder rather than silence.
   */
  private reconcilePending(): void {
    const pending = this.currentCtx?.hasPendingMessages?.() ?? false;
    const empty = !this.queueMirror.steering.length && !this.queueMirror.followUp.length;
    if (!pending) {
      if (!empty || this.queuePlaceholder) {
        this.queueMirror = { steering: [], followUp: [] };
        this.queuePlaceholder = false;
        this.publishQueue([], []);
      }
      return;
    }
    if (empty && !this.queuePlaceholder) {
      this.queuePlaceholder = true;
      this.publishQueue(["queued in pi"], []); // placeholder, not a mirror entry
    }
  }

  private startQueueWatch(): void {
    if (this.queueWatchTimer) return;
    const tick = () => {
      this.queueWatchTimer = null;
      if (!this.busy) return;
      this.reconcilePending();
      this.queueWatchTimer = setTimeout(tick, 900);
    };
    this.queueWatchTimer = setTimeout(tick, 900);
  }

  private stopQueueWatch(): void {
    if (this.queueWatchTimer) {
      clearTimeout(this.queueWatchTimer);
      this.queueWatchTimer = null;
    }
  }

  /**
   * Publish agent.state presence, carrying the current error text when set.
   * Stamped: the server keeps last-write-wins by stamp, so a stale presence
   * delivered after a newer one (reconnect replay) cannot flip the web badge.
   */
  private publishPresence(): void {
    const payload: Record<string, unknown> = { busy: this.busy };
    const stamp = Math.max(this.nowFn(), this.presenceStamp + 1);
    this.presenceStamp = stamp;
    payload.stamp = stamp;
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
      ...(this.continuedFromPath ? { continued_from_path: this.continuedFromPath } : {}),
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
      extension_version: this.deps.extVersion ?? "0.1.0",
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
      chain: this.chainSummary(),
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
    const h = osHostname();
    if (h) return h;
  } catch {
    /* environment below us */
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
      // spec form takes the protocols array directly; the headers object is
      // the runtime's nonstandard extension for the legacy path
      new WS(url, (opts.protocols ?? { headers: opts.headers ?? {} }) as any) as unknown as import("./connection.ts").WebSocketLike;
  }
  // No 'ws' runtime dependency is added; we only feature-detect.
  return undefined;
}
