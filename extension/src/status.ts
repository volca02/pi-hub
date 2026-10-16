/**
 * Status state machine (spec 6.1) + coalesced footer rendering (spec 6.2/6.3).
 *
 * Priority (highest first):
 *   disabled/not-configured -> config-auth error -> transport offline ->
 *   degraded/gap -> syncing -> synced
 *
 * The store keeps only plain data. Rendering happens only when a *live* pi
 * context is supplied by the caller (event/command handler); the store never
 * holds a ctx, and renders are coalesced to at most ~2 per second.
 */

export type HubState =
  | "not_configured"
  | "disabled"
  | "connecting"
  | "auth"
  | "syncing"
  | "synced"
  | "offline"
  | "error"
  | "degraded";

export interface StatusSnapshot {
  state: HubState;
  pending: number;
  pendingBytes: number;
  message?: string;
  updated_ms: number;
}

/** Footer text per state (spec 6.1). */
export function stateText(state: HubState, pending: number): string {
  const n = pending > 0 ? ` (${pending})` : "";
  switch (state) {
    case "not_configured":
      return "Hub: setup";
    case "disabled":
      return "Hub: off";
    case "connecting":
      return "Hub: connecting";
    case "auth":
      return "Hub: auth";
    case "syncing":
      return `Hub: syncing${n}`;
    case "synced":
      return "Hub: synced";
    case "offline":
      return `Hub: offline${n}`;
    case "error":
      return "Hub: error";
    case "degraded":
      return `Hub: degraded${n}`;
  }
}

const PRIORITY: Record<HubState, number> = {
  disabled: 0,
  not_configured: 0,
  error: 1,
  offline: 2,
  degraded: 3,
  syncing: 4,
  synced: 5,
  connecting: 2, // transport not yet established: report like offline position
  auth: 2,
};

export interface RenderContext {
  /** ctx.ui.setStatus - supplied by the caller from a fresh pi context. */
  setStatus: (key: string, text: string | undefined) => void;
}

export class StatusStore {
  /** User-level opt-out via /hub-off. Survives reconnect attempts. */
  disabled = false;

  private workerState: HubState = "connecting";
  private configError = false;
  private notConfigured = false;
  private degraded = false;
  private pending = 0;
  private pendingBytes = 0;
  private updatedAt = Date.now();

  /** render coalescing (<=2/s) */
  private readonly minRenderIntervalMs: number;
  private lastRenderAt = 0;
  private lastRenderedText: string | null | undefined = undefined; // undefined = never rendered
  private timer: ReturnType<typeof setTimeout> | null = null;
  private renderCtx: RenderContext | null = null;
  private cleared = false;

  constructor(minRenderIntervalMs = 500) {
    this.minRenderIntervalMs = minRenderIntervalMs;
  }

  /** Resolve the effective state using spec priority ordering. */
  resolve(): HubState {
    if (this.disabled) return "disabled";
    if (this.notConfigured) return "not_configured";
    if (this.configError) return "error";
    if (this.workerState === "error" || this.workerState === "offline") return this.workerState;
    if (this.workerState === "connecting" || this.workerState === "auth") return this.workerState;
    if (this.degraded) return "degraded";
    if (this.workerState === "syncing") return "syncing";
    if (this.workerState === "synced") return "synced";
    return this.workerState;
  }

  /** Priority comparison helper (lower number = higher priority). */
  static priority(state: HubState): number {
    return PRIORITY[state];
  }

  setDisabled(v: boolean): void {
    this.disabled = v;
    this.touch();
  }

  setNotConfigured(v: boolean): void {
    this.notConfigured = v;
    this.touch();
  }

  setConfigError(v: boolean): void {
    this.configError = v;
    this.touch();
  }

  setDegraded(v: boolean): void {
    this.degraded = v;
    this.touch();
  }

  /** Report the connection worker's transport/sync state. */
  setWorkerState(s: HubState): void {
    this.workerState = s;
    this.touch();
  }

  setPending(count: number, bytes: number): void {
    this.pending = count;
    this.pendingBytes = bytes;
    this.touch();
  }

  private touch(): void {
    this.updatedAt = Date.now();
    this.scheduleRender();
  }

  snapshot(): StatusSnapshot {
    const state = this.resolve();
    return {
      state,
      pending: this.pending,
      pendingBytes: this.pendingBytes,
      message: stateText(state, this.pending),
      updated_ms: this.updatedAt,
    };
  }

  /** Text that should currently be visible, or undefined when cleared. */
  targetText(): string {
    const state = this.resolve();
    return stateText(state, this.pending);
  }

  /**
   * Attach the freshest live render context (called from pi event/command
   * handlers only). Never store these across generations: callers re-supply
   * them on each safe render point; we keep only the latest reference and use
   * it immediately inside try/catch.
   */
  bindRenderContext(ctx: RenderContext): void {
    this.renderCtx = ctx;
    this.cleared = false;
    this.flush();
  }

  unbindRenderContext(): void {
    this.renderCtx = null;
  }

  /** Number of coalesced (deferred) renders observed - exposed for tests/doctor. */
  coalescedRenders = 0;

  private scheduleRender(): void {
    if (this.timer) return;
    const now = Date.now();
    const wait = Math.max(0, this.lastRenderAt + this.minRenderIntervalMs - now);
    this.coalescedRenders++;
    this.timer = setTimeout(() => {
      this.timer = null;
      this.flush();
    }, wait);
    // Do not keep the process alive for a status render.
    const t = this.timer as unknown as { unref?: () => void };
    if (typeof t.unref === "function") t.unref();
  }

  /** Render now if a live context exists and enough time passed since last render. */
  flush(): void {
    if (!this.renderCtx) return;
    const text = this.cleared ? undefined : this.targetText();
    if (text === this.lastRenderedText) return;
    const now = Date.now();
    if (this.lastRenderedText !== undefined && now - this.lastRenderAt < this.minRenderIntervalMs) {
      this.scheduleRender();
      return;
    }
    try {
      this.renderCtx.setStatus("pi-hub", text);
    } catch {
      // stale or broken UI context: drop the render, retry at next safe point
      this.renderCtx = null;
      return;
    }
  }

  /** Clear the footer (session_shutdown). Idempotent. */
  clear(): void {
    this.cleared = true;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (this.renderCtx) {
      try {
        this.renderCtx.setStatus("pi-hub", undefined);
      } catch {
        /* ignore */
      }
    }
    this.renderCtx = null;
    this.lastRenderedText = undefined;
  }

  stop(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    this.renderCtx = null;
  }
}
