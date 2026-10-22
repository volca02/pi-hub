/**
 * Pi event adapters: synchronous normalize + outbox enqueue only (spec 5.2).
 *
 * Nothing here awaits or performs I/O. Every handler body is wrapped so that a
 * normalization throw can never propagate into pi.
 */

import type { Lifecycle } from "./lifecycle.ts";
import type { HistoryMessage } from "./protocol.ts";
import { frameByteLength } from "./protocol.ts";
import { takePendingRemotePromptCmd } from "./lifecycle.ts";
import type { ExtensionAPIT, ExtensionContextT, SessionEntryT, AgentMessageT } from "./pi-shim.js";

const MAX_ARGS_BYTES = 4 * 1024; // tool.start args cap (contract)
const MAX_OUTPUT_BYTES = 16 * 1024; // tool.end output cap (contract)
const MAX_SNAPSHOT_MESSAGES = 400;
const MAX_SNAPSHOT_TEXT = 8 * 1024;
const MAX_SNAPSHOT_TOTAL = 6 * 1024 * 1024;

export function truncate(s: string, max: number): string {
  if (s.length <= max) return s;
  return s.slice(0, max) + "...[truncated]";
}

/**
 * Tool arguments seen at tool_execution_start, remembered until the call ends.
 * The live tool.end frame used to carry output only, which made every tool
 * card depend on its start frame still being reachable when the browser built
 * its view - and pi does not deliver them in that order (tool_execution_update
 * precedes tool_execution_start for most tools, bug83). An end that carries
 * its own args stands on its own. Bounded, because a session that leaks tool
 * calls must not grow extension memory with them.
 */
export class ToolArgsLedger {
  private readonly seen = new Map<string, string>();
  constructor(private readonly max = 512) {}
  remember(id: string, args: string): void {
    if (!id) return;
    while (this.seen.size >= this.max) {
      const oldest = this.seen.keys().next();
      if (oldest.done) break;
      this.seen.delete(oldest.value);
    }
    this.seen.set(id, args);
  }
  get(id: string): string | undefined {
    return this.seen.get(id);
  }
  forget(id: string): void {
    this.seen.delete(id);
  }
  get size(): number {
    return this.seen.size;
  }
}

/**
 * Fit serialized tool args under a byte budget WITHOUT corrupting them.
 * A raw slice turns the JSON string invalid, and every consumer's parse
 * then falls back to "?" - a heredoc-heavy bash card rendered as "$ ?".
 * Shrink string fields in place instead: the result stays valid JSON and
 * every field keeps a (truncated) value.
 */
export function capArgsJson(raw: string, max: number): string {
  if (raw.length <= max) return raw;
  try {
    const obj = JSON.parse(raw) as Record<string, unknown>;
    const shrink = (n: number) => {
      for (const [k, v] of Object.entries(obj))
        if (typeof v === "string" && v.length > n) obj[k] = v.slice(0, n) + "...[truncated]";
    };
    for (const budget of [2000, 500, 100, 24]) {
      shrink(budget);
      const fitted = JSON.stringify(obj);
      if (fitted.length <= max) return fitted;
    }
    // last resort: keys with tiny heads always fit, and stay honest about it
    return JSON.stringify(
      Object.fromEntries(
        Object.entries(obj).map(([k, v]) => [
          k,
          typeof v === "string" ? v.slice(0, 8) + "…[truncated]" : Array.isArray(v) ? "[array]" : v && typeof v === "object" ? "{object}" : v,
        ]),
      ),
    );
  } catch {
    return raw.slice(0, max);
  }
}

export function textOf(content: unknown): string {
  try {
    if (typeof content === "string") return content;
    if (Array.isArray(content)) {
      const parts: string[] = [];
      for (const c of content) {
        if (c && typeof c === "object") {
          const cc = c as { type?: string; text?: string };
          if (cc.type === "text" && typeof cc.text === "string") parts.push(cc.text);
        }
      }
      return parts.join("\n");
    }
  } catch {
    /* defensive */
  }
  return "";
}

export function thinkingOf(content: unknown): string | undefined {
  try {
    if (Array.isArray(content)) {
      const parts: string[] = [];
      for (const c of content) {
        if (c && typeof c === "object") {
          const cc = c as { type?: string; thinking?: string };
          if (cc.type === "thinking" && typeof cc.thinking === "string") parts.push(cc.thinking);
        }
      }
      if (parts.length) return parts.join("\n");
    }
  } catch {
    /* defensive */
  }
  return undefined;
}

function toolCallsOf(content: unknown): Array<{ id: string; name: string; arguments: unknown }> {
  const out: Array<{ id: string; name: string; arguments: unknown }> = [];
  try {
    if (Array.isArray(content)) {
      for (const c of content) {
        if (c && typeof c === "object") {
          const cc = c as { type?: string; id?: string; name?: string; arguments?: unknown };
          if (cc.type === "toolCall" && typeof cc.id === "string") {
            out.push({ id: cc.id, name: String(cc.name ?? "tool"), arguments: cc.arguments });
          }
        }
      }
    }
  } catch {
    /* defensive */
  }
  return out;
}

export function roleOf(msg: AgentMessageT | undefined): "user" | "assistant" | "toolResult" | "other" {
  const r = (msg as { role?: unknown } | undefined)?.role;
  if (r === "user" || r === "assistant" || r === "toolResult") return r;
  return "other";
}

/** Track the current assistant message's tool calls so tool.* can carry message_id. */
export class MessageIndex {
  private byToolCall = new Map<string, string>();

  noteAssistant(messageId: string, content: unknown): void {
    for (const tc of toolCallsOf(content)) this.byToolCall.set(tc.id, messageId);
  }

  messageIdFor(toolCallId: string): string {
    return this.byToolCall.get(toolCallId) ?? "";
  }

  clear(): void {
    this.byToolCall.clear();
  }
}

/**
 * Stable ids for live messages.
 *
 * pi hands the SAME message object to message_start, every message_update and
 * message_end of one message, so the id is keyed on object identity, with a
 * per-role open-message fallback in case a runtime version swaps objects.
 * The previous derivation (role + timestamp + hash of the leading 48 chars)
 * changed while a message streamed (the "leading" text grows with every
 * delta), so each delta got a fresh message_id and the web view split one
 * message into a column of fragments. Ids are salted per process so ids from
 * an earlier pi run in the same session can never alias.
 */
export class LiveMessageIds {
  private byObj = new WeakMap<object, string>();
  private openByRole = new Map<string, string>();
  private counter = 0;
  private readonly salt: string;

  constructor(salt?: string) {
    this.salt = salt || Math.random().toString(36).slice(2, 8);
  }

  begin(msg: unknown, role: string): string {
    const id = `m${this.salt}_${++this.counter}`;
    if (msg && typeof msg === "object") this.byObj.set(msg as object, id);
    this.openByRole.set(role, id);
    return id;
  }

  current(msg: unknown, role: string): string {
    if (msg && typeof msg === "object") {
      const id = this.byObj.get(msg as object);
      if (id) return id;
    }
    const open = this.openByRole.get(role);
    if (open) return open;
    return this.begin(msg, role); // missed message_start: adopt mid-stream
  }

  end(msg: unknown, role: string): string {
    const id = this.current(msg, role);
    this.openByRole.delete(role);
    return id;
  }
}

export interface RegisteredHandlers {
  index: MessageIndex;
}

/** Register all pi.on handlers. Must be called from the extension factory. */
export function registerEventHandlers(pi: ExtensionAPIT, lc: Lifecycle): RegisteredHandlers {
  const index = new MessageIndex();
  // tool_call_id -> capped args JSON, from start until end (bug83)
  const toolArgs = new ToolArgsLedger();
  const liveIds = new LiveMessageIds();

  const safe =
    (name: string, fn: (event: any, ctx: ExtensionContextT) => void) =>
    (event: any, ctx: ExtensionContextT): void => {
      try {
        // Startup edge, lazily: child AgentSessions (pi-subagents) never fire
        // session_start for their extension runners - a subagent's pi-hub
        // instance would otherwise sit dormant while its agent works (and the
        // manager DOES emit session_shutdown on child teardown, so teardown
        // was never the problem). Any first handled event starts the session.
        if (ctx && name !== "session_start" && name !== "session_shutdown" && !lc.hasSession) {
          lc.onSessionStart(pi, ctx);
          try {
            lc.bindSessionManager(ctx.sessionManager, ctx.model?.id, ctx.thinkingLevel);
          } catch {
            /* context shape guard lives in onSessionStart already */
          }
        }
        fn(event, ctx);
      } catch (e) {
        try {
          lc.setLastError(`handler ${name} failed: ${(e as Error).message}`);
        } catch {
          /* never throw into pi */
        }
      }
    };

  pi.on(
    "session_start",
    safe("session_start", (event, ctx) => {
      index.clear();
      lc.onSessionStart(pi, ctx, event);
      lc.bindSessionManager(ctx.sessionManager, ctx.model?.id, ctx.thinkingLevel);
    }),
  );

  pi.on(
    "session_shutdown",
    safe("session_shutdown", () => {
      lc.onSessionShutdown();
    }),
  );

  pi.on(
    "session_info_changed",
    safe("session_info_changed", (event, ctx) => {
      lc.captureContext(ctx);
      lc.bindSessionManager(ctx.sessionManager);
      lc.setSessionMeta({ name: typeof event.name === "string" ? event.name : undefined });
    }),
  );

  pi.on(
    "session_compact",
    safe("session_compact", (event, ctx) => {
      // Compaction rewrites the branch on purpose: the chain grows a
      // session.compact marker and the new range is pushed like any other
      // entry. No resync flag, no snapshot: the chain IS the repair.
      lc.captureContext(ctx);
      lc.bindSessionManager(ctx.sessionManager);
      const reason = (event as { reason?: string } | undefined)?.reason ?? "manual";
      lc.enqueue("session.compact", { reason });
      lc.reconcileChain("compaction");
    }),
  );

  // Accessible slash-command registry (extension commands, prompt templates,
  // skills). pi.getCommands() is the authority; digest-deduped stamps keep it
  // current across /reload and late registrations.
  const syncCommands = () => {
    try {
      const list = (pi as unknown as { getCommands?: () => Array<{ name: string; description?: string; source?: string }> })
        .getCommands?.();
      if (Array.isArray(list)) lc.publishCommands(list);
    } catch {
      /* registry unavailable on this pi build: menu falls back to hub-native */
    }
  };
  lc.syncCommands = syncCommands;

  // What is queued in pi, mirrored: pi.on("input") sees every prompt
  // (console, hub, template) BEFORE delivery and carries pi's queue mode;
  // pi's queue_update event is TUI/JSON-only and never reaches extensions.
  // The mirror publishes digest snapshots (agent.queue); see lifecycle.
  pi.on(
    "input",
    safe("input", (event, ctx) => {
      lc.captureContext(ctx);
      const e = event as { text?: unknown; streamingBehavior?: unknown };
      const mode = e.streamingBehavior;
      if (mode === "steer" || mode === "followUp") lc.noteQueued(String(e.text ?? ""), mode);
      // observation only: return nothing so pi continues normal delivery
    }),
  );

  pi.on(
    "compaction_start",
    safe("compaction_start", (event) => {
      // Live "compacting..." interleave; the durable session.compact marker
      // (from session_compact or the chain) replaces it when compaction ends.
      const reason = (event as { reason?: string } | undefined)?.reason ?? "manual";
      lc.enqueue("session.compacting", { reason });
    }),
  );

  pi.on(
    "agent_start",
    safe("agent_start", (_event, ctx) => {
      lc.captureContext(ctx);
      lc.setBusy(true);
    }),
  );

  pi.on(
    "agent_end",
    safe("agent_end", (_event, ctx) => {
      lc.captureContext(ctx);
      lc.setBusy(false);
      // The turn's entries are appended: push whatever the hub lacks.
      lc.reconcileChain("agent_end");
    }),
  );

  pi.on(
    "agent_settled",
    safe("agent_settled", (_event, ctx) => {
      lc.captureContext(ctx);
      lc.setBusy(false);
      lc.syncCommands();
      lc.reconcileChain("agent_settled");
    }),
  );

  pi.on(
    "message_start",
    safe("message_start", (event, ctx) => {
      const role = roleOf(event.message);
      if (role === "other") return;
      if (role === "toolResult") return; // tool.end covers tool results
      const msg = event.message as { timestamp?: number; content?: unknown };
      const id = liveIds.begin(msg, role);
      if (role === "assistant") index.noteAssistant(id, msg.content);
      lc.enqueue("message.start", { message_id: id, role });
    }),
  );

  pi.on(
    "message_update",
    safe("message_update", (event, ctx) => {
      // Payload is { message, assistantMessageEvent? }. Normalize defensively:
      // only text/thinking deltas become message.delta frames.
      const ame = event.assistantMessageEvent;
      if (!ame || typeof ame.type !== "string") return;
      const delta = typeof ame.delta === "string" ? ame.delta : undefined;
      if (delta === undefined || delta.length === 0) return;
      let block: "text" | "thinking" | undefined;
      if (ame.type === "text_delta") block = "text";
      else if (ame.type === "thinking_delta") block = "thinking";
      if (!block) return;
      const msg = event.message as { timestamp?: number; content?: unknown };
      const id = liveIds.current(msg, roleOf(event.message));
      lc.enqueue("message.delta", { message_id: id, block, text: delta });
    }),
  );

  pi.on(
    "message_end",
    safe("message_end", (event, ctx) => {
      const role = roleOf(event.message);
      const msg = event.message as {
        timestamp?: number;
        content?: unknown;
        model?: string;
        usage?: { input?: number; output?: number; cost?: { total?: number } };
        provider?: string;
      };
      if (role === "toolResult") return;
      if (role === "other") return;
      const id = liveIds.end(msg, role);
      if (role === "assistant") index.noteAssistant(id, msg.content);
      const payload: Record<string, unknown> = {
        message_id: id,
        role,
        text: truncate(textOf(msg.content), MAX_SNAPSHOT_TEXT),
      };
      const thinking = thinkingOf(msg.content);
      if (thinking) payload.thinking = truncate(thinking, MAX_SNAPSHOT_TEXT);
      if (typeof msg.model === "string") payload.model = msg.model;
      if (msg.usage && typeof msg.usage === "object") {
        payload.usage = {
          input: Number(msg.usage.input) || 0,
          output: Number(msg.usage.output) || 0,
          cost: Number(msg.usage.cost?.total) || 0,
        };
      }
      if (role === "user") {
        const cmdId = takePendingRemotePromptCmd();
        if (cmdId) {
          payload.source = "remote";
          payload.command_id = cmdId;
        }
        // the queued message is now in flight: retire its mirror entry
        const parts = (msg.content ?? []) as Array<{ type?: string; text?: unknown }>;
        const txt = parts.filter((c) => c.type === "text").map((c) => String(c.text ?? "")).join("\n");
        lc.consumeQueuedByEcho(txt);
      }
      lc.enqueue("message.end", payload);
    }),
  );

  pi.on(
    "tool_execution_start",
    safe("tool_execution_start", (event, ctx) => {
      let args = "";
      try {
        args = JSON.stringify(event.args ?? {});
      } catch {
        args = "{}";
      }
      const capped = capArgsJson(args, MAX_ARGS_BYTES);
      const tcId = String(event.toolCallId ?? "");
      toolArgs.remember(tcId, capped); // the end frame re-uses it (bug83)
      lc.enqueue("tool.start", {
        tool_call_id: tcId,
        message_id: index.messageIdFor(String(event.toolCallId ?? "")),
        name: String(event.toolName ?? "tool"),
        args: capped,
      });
    }),
  );

  // per-toolCallId last-seen update text (spinner/duration noise suppressor)
  const lastToolUpdateNorm = new Map<string, string>();

  pi.on(
    "tool_execution_update",
    safe("tool_execution_update", (event) => {
      let text = "";
      try {
        text = typeof event.partialResult === "string" ? event.partialResult : JSON.stringify(event.partialResult ?? "");
      } catch {
        text = "";
      }
      const id = String(event.toolCallId ?? "");
      // Agent/subagent tools re-emit their whole progress blob every spinner
      // tick (~12/s). Spinner frame and elapsed time are not content: if those
      // are the only changes, the UI has nothing new — drop it at the source.
      const norm = text.replace(/"spinnerFrame":\s*\d+/g, "").replace(/"durationMs":\s*\d+/g, "");
      if (lastToolUpdateNorm.get(id) === norm) return;
      lastToolUpdateNorm.set(id, norm);
      if (lastToolUpdateNorm.size > 64) {
        const oldest = lastToolUpdateNorm.keys().next().value as string | undefined;
        if (oldest !== undefined) lastToolUpdateNorm.delete(oldest);
      }
      lc.enqueue("tool.update", {
        tool_call_id: id,
        name: String(event.toolName ?? "tool"),
        text: truncate(text, 4096),
      });
    }),
  );

  pi.on(
    "tool_execution_end",
    safe("tool_execution_end", (event) => {
      lastToolUpdateNorm.delete(String(event.toolCallId ?? ""));
      let output = "";
      try {
        const r = event.result as { content?: unknown } | string | undefined;
        if (typeof r === "string") output = r;
        else if (r && typeof r === "object" && r.content !== undefined) {
          // pi results are content blocks: ship the text, not the envelope
          output = textOf(r.content) || JSON.stringify(r);
        } else output = JSON.stringify(r ?? "");
      } catch {
        output = "";
      }
      const toolEnd: Record<string, unknown> = {
        tool_call_id: String(event.toolCallId ?? ""),
        message_id: index.messageIdFor(String(event.toolCallId ?? "")),
        name: String(event.toolName ?? "tool"),
        is_error: Boolean(event.isError),
        output: truncate(output, MAX_OUTPUT_BYTES),
      };
      // args ride along (bug83): an end row whose start row never reached this
      // browser, or arrived after it, still knows what it was an answer to
      const knownArgs = toolArgs.get(String(event.toolCallId ?? ""));
      if (knownArgs) toolEnd.args = knownArgs;
      toolArgs.forget(String(event.toolCallId ?? ""));
      // Agent tool: pi-subagents stamps result.details.agentId - the join
      // key between this card and the child's own hub session (SubagentPeek)
      const agentId = (event as { result?: { details?: { agentId?: unknown } } }).result?.details
        ?.agentId;
      if (String(event.toolName ?? "") === "Agent" && typeof agentId === "string" && agentId) {
        toolEnd.agent_id = agentId;
      }
      lc.enqueue("tool.end", toolEnd);
    }),
  );

  // pi-subagents bridge (installed on some machines only): the parent's
  // spawn notifications ride the shared extension event bus. Each becomes a
  // session.link stamp; the server books the child session's parent. Without
  // the subagents package installed these events never fire and nothing
  // here has any effect - the feature degrades to zero, not to errors.
  const bus = (pi as unknown as {
    events?: { on?: (ev: string, h: (d: unknown) => void) => unknown };
  }).events;
  if (bus && typeof bus.on === "function") {
    const link = (status: string) => (data: unknown) => {
      try {
        const d = data as { id?: unknown; type?: unknown; description?: unknown };
        const id = typeof d?.id === "string" ? d.id : "";
        const type = typeof d?.type === "string" ? d.type : "";
        if (!id || !type) return;
        lc.enqueue("session.link", {
          agent: {
            id,
            type,
            status,
            description: typeof d.description === "string" ? d.description : "",
            // pi-subagents names the child session exactly this
            name: `${type}#${id.slice(0, 8)}`,
          },
        });
      } catch {
        /* bridge is observation only */
      }
    };
    bus.on("subagents:created", link("queued"));
    bus.on("subagents:started", link("running"));
    bus.on("subagents:completed", link("completed"));
    bus.on("subagents:failed", link("failed"));
  }

  pi.on(
    "model_select",
    safe("model_select", (event, ctx) => {
      lc.captureContext(ctx);
      const id = event.model && typeof event.model.id === "string" ? event.model.id : undefined;
      lc.bindSessionManager(ctx.sessionManager, id);
      if (id) lc.setSessionMeta({ model: id });
    }),
  );

  pi.on(
    "thinking_level_select",
    safe("thinking_level_select", (event, ctx) => {
      lc.captureContext(ctx);
      lc.bindSessionManager(ctx.sessionManager, undefined, String(event.level ?? ""));
      lc.setSessionMeta({ thinking_level: String(event.level ?? "") });
    }),
  );

  return { index };
}

/**
 * Build a history.snapshot payload from ctx.sessionManager.getBranch().
 * Size-capped; compaction boundaries reset the flattened view (only the
 * entries after the last compaction entry plus the summary are sent).
 *
 * `maxTotalBytes` is the wire budget supplied by the connection worker
 * (max_frame_bytes minus envelope headroom). All per-field caps are derived
 * from it so the payload cannot exceed one frame; the lifecycle applies a
 * final serialize-and-trim guarantee on top.
 */
export function buildSnapshot(
  sm: { getBranch: (fromId?: string) => SessionEntryT[] },
  model?: string,
  thinkingLevel?: string,
  maxTotalBytes?: number,
): { messages: HistoryMessage[]; model?: string; thinking_level?: string } {
  void model;
  void thinkingLevel;
  const cap = Math.max(1024, Math.min(MAX_SNAPSHOT_TOTAL, maxTotalBytes ?? MAX_SNAPSHOT_TOTAL));
  const textCap = Math.max(256, Math.min(MAX_SNAPSHOT_TEXT, Math.floor(cap / 8)));
  const thinkingCap = Math.max(128, Math.min(2048, Math.floor(cap / 16)));
  const argsCap = Math.max(128, Math.min(512, Math.floor(cap / 32)));
  const entries = sm.getBranch() ?? [];
  let startIdx = 0;
  for (let i = entries.length - 1; i >= 0; i--) {
    if (entries[i].type === "compaction") {
      startIdx = i;
      break;
    }
  }
  const messages: HistoryMessage[] = [];
  let total = 0;
  for (let i = startIdx; i < entries.length && messages.length < MAX_SNAPSHOT_MESSAGES; i++) {
    const e = entries[i];
    try {
      if (e.type === "compaction") {
        const ce = e as { summary?: string; timestamp?: string };
        const text = truncate(String(ce.summary ?? ""), textCap);
        if (text) push({ role: "assistant", text: `[compaction summary] ${text}`, ts_ms: dateMs(ce.timestamp) });
        continue;
      }
      if (e.type !== "message") continue;
      const msg = (e as { message?: AgentMessageT }).message;
      if (!msg) continue;
      const role = roleOf(msg);
      const ts = msgTs(msg);
      if (role === "user") {
        push({ role: "user", text: truncate(textOf((msg as { content?: unknown }).content), textCap), ts_ms: ts });
      } else if (role === "assistant") {
        const content = (msg as { content?: unknown }).content;
        const m: HistoryMessage = {
          role: "assistant",
          text: truncate(textOf(content), textCap),
          ts_ms: ts,
        };
        const th = thinkingOf(content);
        if (th) m.thinking = truncate(th, thinkingCap);
        push(m);
        for (const tc of toolCallsOf(content)) {
          let args = "";
          try {
            args = JSON.stringify(tc.arguments ?? {});
          } catch {
            args = "{}";
          }
          push({
            role: "tool",
            tool_call_id: tc.id,
            name: tc.name,
            text: "",
            // never a raw slice: a corrupted summary is unparseable, and the
            // web renderer reads args to build the card's title
            args_summary: capArgsJson(args, argsCap),
            ts_ms: ts,
          });
        }
      } else if (role === "toolResult") {
        const tr = msg as unknown as {
          toolCallId?: string;
          toolName?: string;
          content?: unknown;
          isError?: boolean;
          details?: { agentId?: unknown };
        };
        push({
          role: "tool",
          tool_call_id: String(tr.toolCallId ?? ""),
          name: String(tr.toolName ?? "tool"),
          text: truncate(textOf(tr.content), textCap),
          is_error: Boolean(tr.isError),
          ts_ms: ts,
          ...(tr.toolName === "Agent" && typeof tr.details?.agentId === "string" && tr.details.agentId
            ? { agent_id: tr.details.agentId }
            : {}),
        } as HistoryMessage);
      }
    } catch {
      /* skip malformed entry */
    }
  }
  return { messages };

  function push(m: HistoryMessage): void {
    total += frameByteLength(m.text) + (m.thinking ? frameByteLength(m.thinking) : 0);
    if (total > cap) return;
    messages.push(m);
  }
}

function msgTs(msg: unknown): number | undefined {
  try {
    const t = (msg as { timestamp?: unknown }).timestamp;
    if (typeof t === "number" && Number.isFinite(t)) return t;
    if (typeof t === "string") return dateMs(t);
  } catch {
    /* defensive */
  }
  return undefined;
}

function dateMs(s: string | undefined): number | undefined {
  if (!s) return undefined;
  const n = Date.parse(s);
  return Number.isFinite(n) ? n : undefined;
}
