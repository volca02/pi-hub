/**
 * Wire protocol v1 frames (docs/internal-contract.md, section "Agent WebSocket").
 * All frames are JSON objects with "v":1 and "type".
 *
 * encode/decode are defensive: decode never throws, it returns undefined for
 * anything that is not a plausible frame.
 */

export const PROTOCOL_VERSION = 1;
export const SUPPORTED_PROTOCOL = 1;

export type EventClass = "canonical" | "intermediate" | "presence";

// ---------------------------------------------------------------------------
// event payloads (event.kind values)
// ---------------------------------------------------------------------------

export interface MessageStartPayload {
  message_id: string;
  role: "user" | "assistant";
}
export interface MessageDeltaPayload {
  message_id: string;
  block: "text" | "thinking";
  text: string;
}
export interface MessageEndPayload {
  message_id: string;
  role: "user" | "assistant";
  text: string;
  thinking?: string;
  source?: "local" | "remote" | null;
  command_id?: string;
  model?: string;
  usage?: { input: number; output: number; cost: number };
}
export interface ToolStartPayload {
  tool_call_id: string;
  message_id: string;
  name: string;
  args: string;
}
export interface ToolUpdatePayload {
  tool_call_id: string;
  name: string;
  text: string;
}
export interface ToolEndPayload {
  tool_call_id: string;
  message_id: string;
  name: string;
  is_error: boolean;
  output: string;
}
export interface AgentStatePayload {
  busy: boolean;
  /** Monotonic ms stamp: last write wins regardless of delivery order. */
  stamp?: number;
}
export interface SessionMetaPayload {
  name?: string;
  model?: string;
  thinking_level?: string;
  cwd?: string;
  context_used?: number;
  context_max?: number;
}
/** History message object, flattened from ctx.sessionManager.getBranch(). */
export interface HistoryMessage {
  role: "user" | "assistant" | "tool";
  tool_call_id?: string;
  text: string;
  thinking?: string;
  name?: string;
  is_error?: boolean;
  ts_ms?: number;
  args_summary?: string;
}
export interface HistorySnapshotPayload {
  messages: HistoryMessage[];
}
export interface HistoryGapPayload {
  from: number;
  to: number;
}

export type EventPayload =
  | MessageStartPayload
  | MessageDeltaPayload
  | MessageEndPayload
  | ToolStartPayload
  | ToolUpdatePayload
  | ToolEndPayload
  | AgentStatePayload
  | SessionMetaPayload
  | HistorySnapshotPayload
  | HistoryGapPayload;

export type EventKind =
  | "message.start"
  | "message.delta"
  | "message.end"
  | "tool.start"
  | "tool.update"
  | "tool.end"
  | "agent.state"
  | "session.meta"
  | "history.snapshot"
  | "history.gap"
  | "session.compact"
  | "agent.queue"
  | "agent.commands"
  | "session.compacting"
  | "session.link";

/** Class of each event kind, per the contract. */
export function classOf(kind: EventKind): EventClass {
  switch (kind) {
    case "message.end":
    case "tool.start":
    case "tool.end":
    case "session.meta":
    case "history.snapshot":
    case "history.gap":
    case "session.compact":
      return "canonical";
    case "agent.queue":
      // authoritative queue snapshot (pi queue_update stamps): latest wins
    case "agent.commands":
      // accessible command registry (pi.getCommands stamps): latest wins
    case "session.compacting":
      // live in-progress marker; session.compact is its durable replacement
    case "session.link":
      // pi-subagents bridge: side-effects sessions.parent_session_id on the
      // server at ingest; the row itself is scratch (never in a window)
    case "message.start":
    case "message.delta":
    case "tool.update":
      return "intermediate";
    case "agent.state":
      return "presence";
  }
}

/** An event ready to be placed into the outbox. */
export interface OutboxEvent {
  kind: EventKind;
  class: EventClass;
  payload: Record<string, unknown>;
}

/** Per-event session upsert metadata (contract "session" field on event frames). */
export interface SessionMetaFrame {
  /** pi's previousSessionFile on resume/fork: the file this conversation continues. */
  continued_from_path?: string;
  native_id: string;
  path?: string;
  name?: string;
  cwd?: string;
  model?: string;
  thinking_level?: string;
  context_used?: number;
  context_max?: number;
}

// ---------------------------------------------------------------------------
// frames
// ---------------------------------------------------------------------------

export interface ActiveSessionInfo {
  native_id: string;
  path?: string;
  name?: string;
  cwd?: string;
  model?: string;
  thinking_level?: string;
}

export interface HelloFrame {
  v: 1;
  type: "hello";
  runtime_id: string;
  machine_name: string;
  extension_version: string;
  pi_version: string;
  capabilities: string[];
  last_seq: number;
  active_session: ActiveSessionInfo | null;
  /** Chain sync ref advertisement (docs/sync-diff-design.md). Non-empty =
   * this runtime reconciles by fast-forward entry push, not snapshots. */
  chain?: ChainRefFrame[];
}

export interface ChainRefFrame {
  native_id: string;
  tip: string | null;
  count: number;
}

/** server->agent: the stored ref differs (or reset/force); renegotiate. */
export interface ChainCheckFrame {
  v: 1;
  type: "chain.check";
  native_id: string;
  server_tip: string | null;
  force?: boolean;
}

/** server->agent: chunk applied fast-forward; tip is the new ref. */
export interface ChainAckFrame {
  v: 1;
  type: "chain.ack";
  native_id: string;
  tip: string | null;
  applied?: number;
}

/** server->agent: rejected push; renegotiate from server_tip. */
export interface ChainRejectFrame {
  v: 1;
  type: "chain.reject";
  native_id: string;
  server_tip: string | null;
  reason: string;
}

/** Any chain negotiation frame delivered to the lifecycle. */
export type ChainInboundFrame = ChainCheckFrame | ChainAckFrame | ChainRejectFrame;

export interface EventFrame {
  v: 1;
  type: "event";
  runtime_id: string;
  seq: number;
  session?: SessionMetaFrame;
  event: { kind: EventKind; class: EventClass } & Record<string, unknown>;
}

export interface HeartbeatFrame {
  v: 1;
  type: "heartbeat";
  runtime_id: string;
  ts: number;
  busy: boolean;
  outbox_events: number;
  outbox_bytes: number;
  dropped_intermediate: number;
}

export type CommandStatusValue = "acknowledged" | "executing" | "completed" | "failed" | "unknown";

export interface CommandStatusFrame {
  v: 1;
  type: "command.status";
  runtime_id: string;
  command_id: string;
  status: CommandStatusValue;
  error: string | null;
}

export interface HelloOkFrame {
  v: 1;
  type: "hello.ok";
  runtime_id: string;
  epoch: number;
  last_seq: number;
  needs_snapshot: boolean;
  heartbeat_interval_ms: number;
  max_frame_bytes: number;
  protocol: number;
}

export interface EventAckFrame {
  v: 1;
  type: "event.ack";
  runtime_id: string;
  seq: number;
}

export interface HeartbeatOkFrame {
  v: 1;
  type: "heartbeat.ok";
  ts: number;
}

export interface CommandExecuteFrame {
  v: 1;
  type: "command.execute";
  command_id: string;
  target: {
    installation_id?: string;
    native_session_id: string;
    runtime_id: string;
  };
  command: string;
  payload?: Record<string, unknown>;
}

export interface SnapshotRequestFrame {
  v: 1;
  type: "snapshot.request";
  reason: "gap" | "cold";
}

export type InboundFrame =
  | HelloOkFrame
  | EventAckFrame
  | HeartbeatOkFrame
  | CommandExecuteFrame
  | SnapshotRequestFrame
  | ChainCheckFrame
  | ChainAckFrame
  | ChainRejectFrame;

// ---------------------------------------------------------------------------
// encode / decode
// ---------------------------------------------------------------------------

export function encodeFrame(frame: unknown): string {
  return JSON.stringify(frame);
}

const frameEncoder = new TextEncoder();

/**
 * Wire size of a string in UTF-8 bytes. Server limits (max_frame_bytes /
 * max_message_size) count BYTES; JS string length counts UTF-16 units, which
 * under-counts CJK/emoji/box-drawing by 2-4x. Comparing `.length` to a byte
 * limit sends oversized frames that axum kills silently mid-connection - a
 * reconnect storm indistinguishable from a network fault. Always measure
 * frames with this before comparing to a byte limit.
 */
export function frameByteLength(s: string): number {
  return frameEncoder.encode(s).length;
}

function isObj(x: unknown): x is Record<string, unknown> {
  return typeof x === "object" && x !== null && !Array.isArray(x);
}

/**
 * Decode a server->agent frame. Returns undefined for malformed/unknown input.
 * Never throws.
 */
export function decodeFrame(raw: string | unknown): InboundFrame | undefined {
  try {
    const obj = typeof raw === "string" ? JSON.parse(raw) : raw;
    if (!isObj(obj)) return undefined;
    if (obj.v !== PROTOCOL_VERSION) return undefined;
    switch (obj.type) {
      case "hello.ok":
        if (typeof obj.epoch !== "number" || typeof obj.last_seq !== "number") return undefined;
        return obj as unknown as HelloOkFrame;
      case "event.ack":
        if (typeof obj.seq !== "number") return undefined;
        return obj as unknown as EventAckFrame;
      case "heartbeat.ok":
        return obj as unknown as HeartbeatOkFrame;
      case "command.execute":
        if (typeof obj.command_id !== "string" || !isObj(obj.target)) return undefined;
        if (typeof obj.command !== "string") return undefined;
        return obj as unknown as CommandExecuteFrame;
      case "snapshot.request":
        return obj as unknown as SnapshotRequestFrame;
      case "chain.check":
        if (typeof obj.native_id !== "string") return undefined;
        if (obj.server_tip !== null && typeof obj.server_tip !== "string") return undefined;
        return obj as unknown as ChainCheckFrame;
      case "chain.ack":
        if (typeof obj.native_id !== "string") return undefined;
        if (obj.tip !== null && typeof obj.tip !== "string") return undefined;
        return obj as unknown as ChainAckFrame;
      case "chain.reject":
        if (typeof obj.native_id !== "string") return undefined;
        if (obj.server_tip !== null && typeof obj.server_tip !== "string") return undefined;
        return obj as unknown as ChainRejectFrame;
      default:
        return undefined;
    }
  } catch {
    return undefined;
  }
}

/** command.status frames can also be produced outside the worker. */
export function encodeCommandStatus(
  runtimeId: string,
  commandId: string,
  status: CommandStatusValue,
  error: string | null,
): string {
  const frame: CommandStatusFrame = {
    v: 1,
    type: "command.status",
    runtime_id: runtimeId,
    command_id: commandId,
    status,
    error,
  };
  return JSON.stringify(frame);
}

/** Build an outbound event frame from an outbox record. */
export function buildEventFrame(
  runtimeId: string,
  seq: number,
  ev: OutboxEvent,
  session: SessionMetaFrame | undefined,
): EventFrame {
  const frame: EventFrame = {
    v: 1,
    type: "event",
    runtime_id: runtimeId,
    seq,
    event: { kind: ev.kind, class: ev.class, ...ev.payload },
  };
  if (session) frame.session = session;
  return frame;
}
