/**
 * Inbound command validation + execution (spec 5.1 "Inbound dispatcher", 10).
 *
 * Validation order:
 *   1. command_id dedup (at-least-once transport, exactly-once execution while
 *      the runtime retains the id)
 *   2. target.runtime_id === our runtime
 *   3. target.native_session_id === the CURRENT session (we never switch
 *      sessions to satisfy a prompt)
 *   4. command kind is in the advertised capability set
 *
 * ---------------------------------------------------------------------------
 * ctx-capture design decision (see also docs/internal-contract.md):
 *
 * pi exposes interrupt/compact as ctx.abort()/ctx.compact(), and ctx is only
 * valid for the handler/command invocation that received it. We therefore:
 *   - store the `pi` object of the current generation (it is the runtime-bound
 *     API object; pi.sendUserMessage / pi.setThinkingLevel are safe on it),
 *   - copy only *plain* snapshots (session id/file/cwd/name, busy) from every
 *     live handler context (lifecycle.captureContext),
 *   - and, per spec 5.5 "current supplied context", keep a reference to the
 *     most recently supplied ctx ("currentCtx"), refreshed on EVERY event and
 *     command. It is used only immediately, guarded by the generation token
 *     and wrapped in try/catch. pi replaces contexts across session changes;
 *     a stale ctx throws (pi's runtime assertActive), which we catch and
 *     report as command failure - we never hold a ctx across generations for
 *     timers or sockets.
 * ---------------------------------------------------------------------------
 */

import type { CommandExecuteFrame, CommandStatusValue } from "./protocol.ts";
import type { ExtensionAPIT, ExtensionContextT } from "./pi-shim.js";

export interface ValidationContext {
  runtimeId: string;
  nativeSessionId: string;
  capabilities: string[];
}

export type Verdict = { ok: true } | { ok: false; reason: string };

const DEDUP_LIMIT = 1000;

export class Dispatch {
  /** command_id -> first-seen. Bounded FIFO of ids retained while runtime lives. */
  private seen = new Map<string, number>();

  validate(frame: CommandExecuteFrame, vctx: ValidationContext): Verdict {
    const id = frame.command_id;
    if (typeof id !== "string" || id.length === 0) return { ok: false, reason: "missing command_id" };
    if (this.seen.has(id)) return { ok: false, reason: "duplicate command_id" };

    const target = frame.target as { runtime_id?: unknown; native_session_id?: unknown } | undefined;
    if (!target || typeof target !== "object") return { ok: false, reason: "missing target" };
    if (target.runtime_id !== undefined && String(target.runtime_id) !== vctx.runtimeId) {
      return { ok: false, reason: "runtime mismatch" };
    }
    if (String(target.native_session_id ?? "") !== vctx.nativeSessionId || !vctx.nativeSessionId) {
      return { ok: false, reason: "target session is not the current session" };
    }
    if (!vctx.capabilities.includes(frame.command)) {
      return { ok: false, reason: `unsupported command '${frame.command}'` };
    }
    // payload sanity
    const p = frame.payload ?? {};
    if (frame.command === "prompt" && typeof (p as { text?: unknown }).text !== "string") {
      return { ok: false, reason: "prompt requires payload.text" };
    }
    if (frame.command === "set_thinking" && typeof (p as { level?: unknown }).level !== "string") {
      return { ok: false, reason: "set_thinking requires payload.level" };
    }
    this.remember(id);
    return { ok: true };
  }

  /** Pre-seed an id as seen (used by tests / replayed dispatches). */
  remember(id: string): void {
    this.seen.set(id, Date.now());
    while (this.seen.size > DEDUP_LIMIT) {
      const oldest = this.seen.keys().next().value as string | undefined;
      if (oldest === undefined) break;
      this.seen.delete(oldest);
    }
  }

  seenCount(): number {
    return this.seen.size;
  }
}

export interface ExecutorDeps {
  pi: ExtensionAPIT | null;
  /** Lifecycle supplies the freshest ctx via getCurrentCtx(). */
  lifecycle: {
    getCurrentCtx: () => ExtensionContextT | null;
    markRemotePrompt: (commandId: string) => void;
    isBusy: () => boolean;
    runtimeId: string;
    /** bug82: re-present applied meta pi will not announce (thinking level) */
    setSessionMeta?: (m: { model?: string; thinking_level?: string }) => void;
    /** report a hub prompt pi has queued (follow-up/steer) to the UI */
  };
  sendStatus: (commandId: string, status: CommandStatusValue, error: string | null) => void;
}

export class CommandExecutor {
  private deps: ExecutorDeps;

  constructor(deps: ExecutorDeps) {
    this.deps = deps;
  }

  /** Execute an already-validated command frame. Never throws. */
  async execute(frame: CommandExecuteFrame): Promise<void> {
    const { sendStatus } = this.deps;
    const id = frame.command_id;
    this.sendStatusSafe(id, "acknowledged", null);
    try {
      switch (frame.command) {
        case "prompt":
          return this.prompt(frame);
        case "interrupt":
          return this.ctxOp(frame, "interrupt");
        case "compact":
          return this.ctxOp(frame, "compact");
        case "set_thinking":
          return this.setThinking(frame);
        default:
          this.sendStatusSafe(id, "failed", `unsupported command '${frame.command}'`);
      }
    } catch (e) {
      this.sendStatusSafe(id, "failed", (e as Error).message);
    }
  }

  private sendStatusSafe(id: string, status: CommandStatusValue, error: string | null): void {
    try {
      this.deps.sendStatus(id, status, error);
    } catch {
      /* status frames are best-effort */
    }
  }

  private prompt(frame: CommandExecuteFrame): void {
    const pi = this.deps.pi;
    if (!pi) {
      this.sendStatusSafe(frame.command_id, "failed", "no active pi runtime");
      return;
    }
    const text = String((frame.payload as { text?: unknown }).text ?? "");
    if (text.length === 0) {
      this.sendStatusSafe(frame.command_id, "failed", "empty prompt");
      return;
    }
    this.sendStatusSafe(frame.command_id, "executing", null);
    // Idle: plain delivery. Busy: the sender chooses - steer injects into
    // the running generation, follow-up (the default) queues behind it.
    // Unknown or absent intent stays follow-up, matching older senders.
    const wanted = (frame.payload as { deliver_as?: unknown }).deliver_as;
    const deliverAs = this.deps.lifecycle.isBusy() ? (wanted === "steer" ? "steer" as const : ("followUp" as const)) : undefined;
    this.deps.lifecycle.markRemotePrompt(frame.command_id);
    pi.sendUserMessage(text, deliverAs ? { deliverAs } : undefined);
    // (busy prompts need no queue notice here: pi's input event fires for
    // hub-delivered text too, and the queue mirror stamps it.)
    // Accepted and queued/steered. The message.end echo tagged with this
    // command_id is the durable completion proof for the server.
    this.noteEcho(frame.command_id);
  }

  private noteEcho(commandId: string): void {
    // Design choice: command completion for `prompt` is proven on the server
    // side by the tagged message.end canonical event (payload carries
    // command_id + source:"remote"). We deliberately do NOT poll for that
    // echo here: a client-side timer cannot distinguish "not yet run" from
    // "already durable on the server", and a wrong 'completed' would be
    // worse than the server's own reconciliation (contract: no further
    // command.status + no events => server surfaces 'unknown').
    void commandId;
  }

  private ctxOp(frame: CommandExecuteFrame, op: "interrupt" | "compact"): void {
    const ctx = this.deps.lifecycle.getCurrentCtx();
    if (!ctx) {
      this.sendStatusSafe(frame.command_id, "failed", "no live context available");
      return;
    }
    this.sendStatusSafe(frame.command_id, "executing", null);
    // Freshness guard: use the most recently supplied context immediately.
    // A replaced/stale context throws (caught below) and is reported failed.
    if (op === "interrupt") {
      ctx.abort();
    } else {
      ctx.compact();
    }
    this.sendStatusSafe(frame.command_id, "completed", null);
  }

  private setThinking(frame: CommandExecuteFrame): void {
    const pi = this.deps.pi;
    if (!pi) {
      this.sendStatusSafe(frame.command_id, "failed", "no active pi runtime");
      return;
    }
    const level = String((frame.payload as { level?: unknown }).level ?? "");
    const allowed = ["minimal", "low", "medium", "high", "xhigh", "max"];
    if (!allowed.includes(level)) {
      this.sendStatusSafe(frame.command_id, "failed", `invalid thinking level '${level}'`);
      return;
    }
    this.sendStatusSafe(frame.command_id, "executing", null);
    pi.setThinkingLevel(level as any);
    // bug82: pi's setter is silent - session_info_changed covers the name
    // only, and thinking changes emit nothing. The web switch reads
    // session.meta, so unless WE announce the applied level, the UI keeps
    // showing "off" while the model visibly thinks.
    this.deps.lifecycle.setSessionMeta?.({ thinking_level: level });
    this.sendStatusSafe(frame.command_id, "completed", null);
  }
}

/** Small factory so lifecycle can wire deps without circular imports at type level. */
export function makeCommandExecutor(deps: {
  pi: ExtensionAPIT | null;
  lifecycle: {
    getCurrentCtx: () => ExtensionContextT | null;
    markRemotePrompt: (commandId: string) => void;
    isBusy: () => boolean;
    runtimeId: string;
    setSessionMeta?: (m: { model?: string; thinking_level?: string }) => void;
  };
  sendStatus: (commandId: string, status: CommandStatusValue, error: string | null) => void;
}): CommandExecutor {
  return new CommandExecutor(deps);
}
