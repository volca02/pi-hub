/**
 * Minimal type shim for the Pi coding-agent extension API.
 *
 * Verified against the installed pi 1.0.3:
 *   /home/volca/.local/lib/node_modules/lib/node_modules/@earendil-works/pi-coding-agent/dist/core/extensions/types.d.ts
 *   /home/volca/.local/lib/node_modules/lib/node_modules/@earendil-works/pi-coding-agent/dist/core/session-manager.d.ts
 *   /home/volca/.local/lib/node_modules/lib/node_modules/@earendil-works/pi-coding-agent/node_modules/@earendil-works/pi-ai (AssistantMessage, Usage, ThinkingLevel)
 *
 * Only the members pi-hub actually uses are declared here. Payloads are typed
 * loosely on purpose (defensive normalization happens in events.ts), because
 * pi may add fields between versions.
 */

// ---------------------------------------------------------------------------
// pi-ai message shapes (subset)
// ---------------------------------------------------------------------------

export type ThinkingLevel = "minimal" | "low" | "medium" | "high" | "xhigh" | "max";

export interface TextContent {
  type: "text";
  text: string;
}

export interface ThinkingContent {
  type: "thinking";
  thinking: string;
}

export interface ImageContent {
  type: "image";
  data: string;
  mimeType: string;
}

export interface ToolCall {
  type: "toolCall";
  id: string;
  name: string;
  arguments: Record<string, unknown>;
}

export interface Usage {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  totalTokens: number;
  cost: { input: number; output: number; cacheRead: number; cacheWrite: number; total: number };
}

export type StopReason =
  | "pending"
  | "stop"
  | "length"
  | "toolUse"
  | "error"
  | "aborted"
  | "deferred";

export interface UserMessageT {
  role: "user";
  content: string | (TextContent | ImageContent)[];
  timestamp: number;
}

export interface AssistantMessageT {
  role: "assistant";
  content: (TextContent | ThinkingContent | ToolCall)[];
  api: string;
  provider: string;
  model: string;
  usage: Usage;
  stopReason: StopReason;
  errorMessage?: string;
  timestamp: number;
}

export interface ToolResultMessageT {
  role: "toolResult";
  toolCallId: string;
  toolName: string;
  content: (TextContent | ImageContent)[];
  isError: boolean;
  timestamp: number;
}

/** AgentMessage in pi is a widened union; custom roles are possible. */
export type AgentMessageT =
  | UserMessageT
  | AssistantMessageT
  | ToolResultMessageT
  | { role: string; [key: string]: unknown };

/** AssistantMessageEvent from pi-ai (stream event carried by message_update). */
export type AssistantMessageEventT =
  | { type: string; delta?: string; content?: string; contentIndex?: number; text?: string }
  | { type: "text_delta"; delta: string; contentIndex: number }
  | { type: "thinking_delta"; delta: string; contentIndex: number }
  | { type: "toolcall_delta"; delta: string; contentIndex: number };

// ---------------------------------------------------------------------------
// session manager (read-only subset)
// ---------------------------------------------------------------------------

export interface SessionEntryBase {
  type: string;
  id: string;
  parentId: string | null;
  timestamp: string;
}

export interface SessionMessageEntry extends SessionEntryBase {
  type: "message";
  message: AgentMessageT;
}

export interface CompactionEntryT extends SessionEntryBase {
  type: "compaction";
  summary: string;
  firstKeptEntryId: string;
  tokensBefore: number;
}

export type SessionEntryT =
  | SessionMessageEntry
  | CompactionEntryT
  | (SessionEntryBase & { type: string; [key: string]: unknown });

export interface ModelInfoT {
  id: string;
  provider?: string;
  name?: string;
  contextWindow?: number;
}

export interface ContextUsageT {
  tokens: number | null;
  contextWindow: number;
  percent: number | null;
}

export interface ReadonlySessionManagerT {
  getCwd(): string;
  getSessionId(): string;
  getSessionFile(): string | undefined;
  getSessionName(): string | undefined;
  getBranch(fromId?: string): SessionEntryT[];
}

// ---------------------------------------------------------------------------
// extension UI + context
// ---------------------------------------------------------------------------

export type ExtensionMode = "tui" | "rpc" | "json" | "print";

export interface ExtensionUIContextT {
  setStatus(key: string, text: string | undefined): void;
  notify(message: string, type?: "info" | "warning" | "error"): void;
  input(title: string, placeholder?: string, opts?: { timeout?: number }): Promise<string | undefined>;
  editor(title: string, prefill?: string): Promise<string | undefined>;
  confirm(title: string, message: string, opts?: { timeout?: number }): Promise<boolean>;
}

export interface ExtensionContextT {
  ui: ExtensionUIContextT;
  mode: ExtensionMode;
  hasUI: boolean;
  cwd: string;
  sessionManager: ReadonlySessionManagerT;
  model: ModelInfoT | undefined;
  thinkingLevel?: ThinkingLevel;
  isIdle(): boolean;
  signal: AbortSignal | undefined;
  abort(): void;
  hasPendingMessages(): boolean;
  getContextUsage(): ContextUsageT | undefined;
  compact(options?: unknown): void;
}

export interface ExtensionCommandContextT extends ExtensionContextT {}

// ---------------------------------------------------------------------------
// events (payload fields pi-hub reads)
// ---------------------------------------------------------------------------

export interface SessionStartEventT {
  type: "session_start";
  reason: "startup" | "reload" | "new" | "resume" | "fork";
  previousSessionFile?: string;
}
export interface SessionInfoChangedEventT {
  type: "session_info_changed";
  name: string | undefined;
}
export interface SessionShutdownEventT {
  type: "session_shutdown";
  reason: "quit" | "reload" | "new" | "resume" | "fork";
  targetSessionFile?: string;
}
export interface SessionCompactEventT {
  type: "session_compact";
  reason: "manual" | "threshold" | "overflow";
}
export interface AgentStartEventT {
  type: "agent_start";
}
export interface AgentEndEventT {
  type: "agent_end";
  messages: AgentMessageT[];
}
export interface AgentSettledEventT {
  type: "agent_settled";
}
export interface MessageStartEventT {
  type: "message_start";
  message: AgentMessageT;
}
export interface MessageUpdateEventT {
  type: "message_update";
  message: AgentMessageT;
  assistantMessageEvent?: AssistantMessageEventT;
}
export interface MessageEndEventT {
  type: "message_end";
  message: AgentMessageT;
}
export interface ToolExecutionStartEventT {
  type: "tool_execution_start";
  toolCallId: string;
  toolName: string;
  args: unknown;
}
export interface ToolExecutionUpdateEventT {
  type: "tool_execution_update";
  toolCallId: string;
  toolName: string;
  args: unknown;
  partialResult: unknown;
}
export interface ToolExecutionEndEventT {
  type: "tool_execution_end";
  toolCallId: string;
  toolName: string;
  result: unknown;
  isError: boolean;
}
/** pi-subagents puts { agentId } here for Agent tool results. */
export interface ToolResultDetailsT {
  agentId?: string;
  status?: string;
  subagentType?: string;
}
export interface ModelSelectEventT {
  type: "model_select";
  model: ModelInfoT;
  previousModel: ModelInfoT | undefined;
  source: string;
}
export interface ThinkingLevelSelectEventT {
  type: "thinking_level_select";
  level: ThinkingLevel;
  previousLevel: ThinkingLevel;
}

// ---------------------------------------------------------------------------
// extension API surface
// ---------------------------------------------------------------------------

export interface RegisterCommandOptions {
  description?: string;
  handler: (args: string, ctx: ExtensionCommandContextT) => Promise<void> | void;
}

export interface ExtensionAPIT {
  on(event: string, handler: (event: any, ctx: ExtensionContextT) => unknown): () => void;
  registerCommand(name: string, options: RegisterCommandOptions): void;
  sendUserMessage(
    content: string | (TextContent | ImageContent)[],
    options?: { deliverAs?: "steer" | "followUp"; expandPromptTemplates?: boolean },
  ): void;
  getThinkingLevel(): ThinkingLevel;
  setThinkingLevel(level: ThinkingLevel): void;
  getSessionName(): string | undefined;
}

export type ExtensionFactoryT = (pi: ExtensionAPIT) => void | Promise<void>;
