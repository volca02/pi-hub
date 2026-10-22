export type Role = "admin" | "user" | string;

export interface User {
  id: string;
  username: string;
  email: string;
  role: Role;
  disabled: boolean;
  created_at: string;
}

export interface TokenRecord {
  id: string;
  installation_id: string;
  label: string | null;
  created_at: string;
  expires_at: string | null;
  last_seen_at: string | null;
  revoked_at: string | null;
}

export interface Runtime {
  runtime_id: string;
  epoch: number;
  connected: boolean;
  extension_version: string | null;
  pi_version: string | null;
  capabilities: string[];
  last_heartbeat_at: string | null;
  gap: boolean;
}

export interface Installation {
  id: string;
  machine_name: string;
  created_at: string;
  revoked_at: string | null;
  last_seen_at: string | null;
  runtimes: Runtime[];
}

export type SessionState = "active" | "inactive" | "offline" | string;

export interface SessionSummary {
  id: string;
  installation_id: string;
  machine_name: string;
  native_id: string;
  name: string | null;
  cwd: string | null;
  model: string | null;
  thinking_level: string | null;
  context_used: number | null;
  context_max: number | null;
  archived: boolean;
  active: boolean;
  state: SessionState;
  updated_at: string;
  last_event_at: string | null;
  gap: boolean;
  pending_commands: number;
  busy?: boolean;
  /** subagent lineage (session.link): set on child sessions spawned by an
   * Agent-tool call in another session; parent_name avoids a second fetch */
  parent_session_id?: string | null;
  parent_name?: string | null;
  agent_id?: string | null;
  agent_type?: string | null;
}

export type EventClass = "canonical" | "intermediate" | "presence" | string;

export interface EventRow {
  id: number;
  session_id: string;
  sequence: number;
  kind: string;
  class: EventClass;
  payload: Record<string, unknown>;
  created_at: string;
  /** fanout: the chain rows that landed in the same push (applied as a unit) */
  batch?: EventRow[];
}

export type CommandStatus =
  | "pending"
  | "dispatched"
  | "acknowledged"
  | "executing"
  | "completed"
  | "failed"
  | "cancelled"
  | "unknown"
  | string;

export interface Command {
  id: string;
  session_id: string;
  kind: string;
  payload: Record<string, unknown> | null;
  status: CommandStatus;
  position: number | null;
  error: string | null;
  created_at: string;
  dispatched_at: string | null;
  completed_at: string | null;
}

/* ---------- event payloads (contract) ---------- */

export interface MessageStartPayload {
  message_id: string;
  role: string;
}
export interface MessageDeltaPayload {
  message_id: string;
  block: "text" | "thinking" | string;
  text: string;
}
export interface MessageEndPayload {
  message_id: string;
  role: string;
  text: string;
  thinking?: string;
  source?: "local" | "remote" | null;
  command_id?: string | null;
  model?: string | null;
  usage?: { input?: number; output?: number; cost?: number };
}
export interface ToolStartPayload {
  tool_call_id: string;
  message_id?: string;
  name: string;
  args?: string;
}
export interface ToolUpdatePayload {
  tool_call_id: string;
  name?: string;
  text: string;
}
export interface ToolEndPayload {
  tool_call_id: string;
  message_id?: string;
  name: string;
  is_error: boolean;
  output?: string;
  args?: string; // chain entries carry the call args (pi keeps them on the assistant entry)
  /** pi-subagents: links an Agent card to the child session */
  agent_id?: string;
}
export interface AgentStatePayload {
  busy: boolean;
  err?: string;
}
export interface SessionMetaPayload {
  name?: string;
  model?: string;
  thinking_level?: string;
  cwd?: string;
  context_used?: number;
  context_max?: number;
}
export interface HistoryMessage {
  role: string;
  tool_call_id?: string;
  text: string;
  thinking?: string;
  name?: string;
  /** capped tool arguments (valid JSON - capArgsJson shrinks values, never slices) */
  args_summary?: string;
  is_error?: boolean;
  ts_ms?: number;
}
export interface HistorySnapshotPayload {
  messages: HistoryMessage[];
}
export interface HistoryGapPayload {
  from: number;
  to: number;
}
export interface SessionCompactPayload {
  reason?: string;
}

/* ---------- browser ws ---------- */

export type ServerFrame =
  | { v: number; type: "session.event"; event: EventRow }
  | { v: number; type: "session.upsert"; session: SessionSummary }
  | { v: number; type: "installation.upsert"; installation: Installation }
  | { v: number; type: "command.update"; command: Command }
  | { v: number; type: "pong" }
  /** local (never on the wire): socket re-opened, refetch what was missed */
  | { v: number; type: "resync" };

export type FrameType = ServerFrame["type"];

/** an accessible slash command as pi reports it (pi.getCommands) */
export interface SlashCommand {
  name: string;
  description?: string;
  source?: string;
}
