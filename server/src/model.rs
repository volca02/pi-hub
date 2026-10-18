use std::sync::Arc;

use serde::{Deserialize, Serialize};
use serde_json::Value;

pub const SESSION_COOKIE: &str = "hub_session";
pub const CSRF_COOKIE: &str = "hub_csrf";
pub const CSRF_HEADER: &str = "x-csrf-token";

/// Command kinds accepted by `POST /sessions/{id}/commands`.
pub const COMMAND_KINDS: &[&str] = &[
    "prompt",
    "interrupt",
    "compact",
    "new_session",
    "switch_session",
    "set_model",
    "set_thinking",
];

/// Capability a runtime must advertise for a command kind (None = always allowed).
pub fn required_capability(kind: &str) -> Option<&'static str> {
    match kind {
        "prompt" => Some("prompt"),
        "interrupt" => Some("interrupt"),
        "compact" => Some("compact"),
        "new_session" => Some("new_session"),
        "switch_session" => Some("switch_session"),
        "set_model" => Some("set_model"),
        "set_thinking" => Some("set_thinking"),
        _ => None,
    }
}

/// Event classes, from `event.class`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum EventClass {
    Canonical,
    Intermediate,
    Presence,
}

impl EventClass {
    pub fn as_str(&self) -> &'static str {
        match self {
            EventClass::Canonical => "canonical",
            EventClass::Intermediate => "intermediate",
            EventClass::Presence => "presence",
        }
    }
}

/// Known `event.kind` values and their class. Unknown kinds are rejected.
pub fn known_event_kind(kind: &str) -> Option<EventClass> {
    Some(match kind {
        "message.start" | "message.delta" | "tool.update" | "agent.queue" | "agent.commands"
        | "session.compacting"
        // Legacy shim: sessions on pre-agent.queue bundles still emit per-item
        // user.queued rows. Live-only (never in history windows) so chips are
        // transient by construction; disappears once the session /reloads.
        | "user.queued" | "session.link" => EventClass::Intermediate,
        "message.end" | "tool.start" | "tool.end" | "session.meta" | "history.snapshot"
        | "history.gap" | "session.compact" => EventClass::Canonical,
        "agent.state" => EventClass::Presence,
        _ => return None,
    })
}

/// Wire payload of `history.snapshot`.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct HistoryMessage {
    pub role: String,
    #[serde(default)]
    pub text: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub thinking: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tool_call_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub args_summary: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub is_error: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ts_ms: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct HistorySnapshot {
    #[serde(default)]
    pub messages: Vec<HistoryMessage>,
}

// ---- API shapes (exact contract field names) ----

#[derive(Debug, Clone, Serialize)]
pub struct UserOut {
    pub id: i64,
    pub username: String,
    pub email: String,
    pub role: String,
    pub disabled: bool,
    pub created_at: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct TokenRecordOut {
    pub id: i64,
    pub installation_id: String,
    pub label: String,
    pub created_at: String,
    pub expires_at: Option<String>,
    pub last_seen_at: Option<String>,
    pub revoked_at: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct RuntimeOut {
    pub runtime_id: String,
    pub epoch: i64,
    pub connected: bool,
    pub extension_version: Option<String>,
    pub pi_version: Option<String>,
    pub capabilities: Vec<String>,
    pub last_heartbeat_at: Option<String>,
    pub gap: bool,
}

#[derive(Debug, Clone, Serialize)]
pub struct InstallationOut {
    pub id: String,
    pub machine_name: Option<String>,
    pub created_at: String,
    pub revoked_at: Option<String>,
    pub last_seen_at: Option<String>,
    pub runtimes: Vec<RuntimeOut>,
}

#[derive(Debug, Clone, Serialize)]
pub struct SessionSummaryOut {
    pub id: String,
    pub installation_id: String,
    pub machine_name: Option<String>,
    pub native_id: String,
    pub name: Option<String>,
    pub cwd: Option<String>,
    pub model: Option<String>,
    pub thinking_level: Option<String>,
    pub context_used: Option<i64>,
    pub context_max: Option<i64>,
    pub archived: bool,
    pub active: bool,
    pub state: String,
    pub updated_at: String,
    pub last_event_at: Option<String>,
    pub gap: bool,
    pub pending_commands: i64,
    /// agent presence (busy flag from stamped agent.state; chain runtimes)
    pub busy: bool,
    /// subagent lineage (session.link): parent hub session + pi-subagents
    /// identity. parent_name rides along so breadcrumbs need no extra fetch.
    pub parent_session_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub parent_name: Option<String>,
    pub agent_id: Option<String>,
    pub agent_type: Option<String>,
    /// '' when this hub owns the session. A hub id marks a replica: the
    /// home hub stays the single writer; reachability keeps the UI honest.
    #[serde(default)]
    pub origin_hub_id: String,
    #[serde(default)]
    pub origin_label: Option<String>,
    #[serde(default)]
    pub origin_reachable: bool,
}

#[derive(Debug, Clone, Serialize)]
pub struct EventOut {
    pub id: i64,
    pub session_id: String,
    pub sequence: i64,
    pub kind: String,
    pub class: String,
    pub payload: Value,
    pub created_at: String,
    /// chain settle push: every row that landed in the same push. Browsers
    /// apply the batch as a unit - the rows share one `replaces` list, so
    /// independent purges would delete each other's rebuilt items.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub batch: Option<Vec<Value>>,
}

#[derive(Debug, Clone, Serialize)]
pub struct CommandOut {
    pub id: String,
    pub session_id: String,
    pub kind: String,
    pub payload: Value,
    pub status: String,
    pub position: i64,
    pub error: Option<String>,
    pub created_at: String,
    pub dispatched_at: Option<String>,
    pub completed_at: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct ActiveSessionIn {
    #[serde(default)]
    pub native_id: Option<String>,
    /// pi's session_start previousSessionFile on resume/fork: the file of the
    /// conversation this session continues, when there is one.
    #[serde(default)]
    pub continued_from_path: Option<String>,
    #[serde(default)]
    pub path: Option<String>,
    #[serde(default)]
    pub name: Option<String>,
    #[serde(default)]
    pub cwd: Option<String>,
    #[serde(default)]
    pub model: Option<String>,
    #[serde(default)]
    pub thinking_level: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct SessionMetaIn {
    #[serde(default)]
    pub native_id: Option<String>,
    #[serde(default)]
    pub path: Option<String>,
    #[serde(default)]
    pub name: Option<String>,
    #[serde(default)]
    pub cwd: Option<String>,
    #[serde(default)]
    pub model: Option<String>,
    #[serde(default)]
    pub thinking_level: Option<String>,
    #[serde(default)]
    pub context_used: Option<i64>,
    #[serde(default)]
    pub context_max: Option<i64>,
}

// ---- Agent WS: agent -> hub ----

#[derive(Debug, Clone, Deserialize)]
pub struct HelloIn {
    #[serde(default)]
    pub v: Option<i64>,
    pub runtime_id: String,
    #[serde(default)]
    pub machine_name: Option<String>,
    #[serde(default)]
    pub extension_version: Option<String>,
    #[serde(default)]
    pub pi_version: Option<String>,
    #[serde(default)]
    pub capabilities: Vec<String>,
    #[serde(default)]
    pub last_seq: Option<i64>,
    /// spec §9.1 alias
    #[serde(default)]
    pub last_local_sequence: Option<i64>,
    #[serde(default)]
    pub installation_id: Option<String>,
    #[serde(default)]
    pub active_session: Option<ActiveSessionIn>,
    /// Chain sync v2 (docs/sync-diff-design.md): ref advertisement. Present
    /// and non-empty => this runtime syncs by fast-forward entry push and
    /// the server must not use the legacy snapshot/gap machinery for it.
    #[serde(default)]
    pub chain: Option<Vec<ChainRef>>,
}

/// One advertised session ref: git-style tip id + entry count.
#[derive(Debug, Clone, Deserialize)]
pub struct ChainRef {
    pub native_id: String,
    #[serde(default)]
    pub tip: Option<String>,
    #[serde(default)]
    pub count: i64,
}

#[derive(Debug, Clone, Deserialize)]
pub struct EventIn {
    #[serde(default)]
    pub v: Option<i64>,
    pub runtime_id: String,
    pub seq: i64,
    #[serde(default)]
    pub session: Option<SessionMetaIn>,
    pub event: Value,
}

#[derive(Debug, Clone, Deserialize)]
pub struct HeartbeatIn {
    #[serde(default)]
    pub v: Option<i64>,
    pub runtime_id: String,
    #[serde(default)]
    pub ts: Option<i64>,
    #[serde(default)]
    pub busy: Option<bool>,
    #[serde(default)]
    pub outbox_events: Option<i64>,
    #[serde(default)]
    pub outbox_bytes: Option<i64>,
    #[serde(default)]
    pub dropped_intermediate: Option<i64>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct CommandStatusIn {
    #[serde(default)]
    pub v: Option<i64>,
    pub runtime_id: String,
    pub command_id: String,
    pub status: String,
    #[serde(default)]
    pub error: Option<String>,
}

/// Loose envelope used to demux inbound agent frames.
#[derive(Debug, Clone, Deserialize)]
pub struct AgentFrame {
    #[serde(default)]
    pub v: Option<i64>,
    #[serde(rename = "type")]
    pub kind: String,
    #[serde(default)]
    pub runtime_id: Option<String>,
}

// ---- Agent WS: hub -> agent ----

#[derive(Debug, Clone, Serialize)]
pub struct HelloOk {
    pub v: i64,
    #[serde(rename = "type")]
    pub kind: &'static str,
    pub runtime_id: String,
    pub epoch: i64,
    pub last_seq: i64,
    pub needs_snapshot: bool,
    pub heartbeat_interval_ms: u64,
    pub max_frame_bytes: usize,
    pub protocol: i64,
}

#[derive(Debug, Clone, Serialize)]
pub struct EventAck {
    pub v: i64,
    #[serde(rename = "type")]
    pub kind: &'static str,
    pub runtime_id: String,
    pub seq: i64,
}

#[derive(Debug, Clone, Serialize)]
pub struct HeartbeatOk {
    pub v: i64,
    #[serde(rename = "type")]
    pub kind: &'static str,
    pub ts: i64,
}

#[derive(Debug, Clone, Serialize)]
pub struct CommandExecute {
    pub v: i64,
    #[serde(rename = "type")]
    pub kind: &'static str,
    pub command_id: String,
    pub target: CommandTarget,
    pub command: String,
    pub payload: Value,
}

#[derive(Debug, Clone, Serialize)]
pub struct CommandTarget {
    pub installation_id: String,
    pub native_session_id: String,
    pub runtime_id: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct SnapshotRequest {
    pub v: i64,
    #[serde(rename = "type")]
    pub kind: &'static str,
    pub reason: String,
}

// ---- Browser WS ----

#[derive(Debug, Clone, Serialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum BrowserFrame {
    #[serde(rename = "session.event")]
    SessionEvent { v: i64, event: EventOut },
    #[serde(rename = "session.upsert")]
    SessionUpsert { v: i64, session: SessionSummaryOut },
    #[serde(rename = "installation.upsert")]
    InstallationUpsert { v: i64, installation: Arc<InstallationOut> },
    #[serde(rename = "command.update")]
    CommandUpdate { v: i64, command: Arc<CommandOut> },
    Pong { v: i64 },
}

impl BrowserFrame {
    pub fn owner_user_id(&self) -> Option<i64> {
        match self {
            // Installations are broadcast to all sockets and filtered per-user.
            BrowserFrame::InstallationUpsert { .. } => None,
            _ => Some(0),
        }
    }
}

/// Internal fan-out message. `owner` is the ACL boundary; `None` means the
/// message is not session-scoped (installations are filtered per user socket).
#[derive(Debug, Clone)]
pub enum FanMsg {
    Event {
        owner: Option<i64>,
        event: EventOut,
    },
    Session {
        owner: Option<i64>,
        session: SessionSummaryOut,
    },
    Installation {
        owner: Option<i64>,
        installation: Arc<InstallationOut>,
    },
    Command {
        owner: Option<i64>,
        command: Arc<CommandOut>,
        session: Option<SessionSummaryOut>,
    },
}

#[cfg(test)]
mod legacy_queue_tests {
    use super::*;
    #[test]
    fn user_queued_is_accepted_as_intermediate() {
        assert!(matches!(known_event_kind("user.queued"), Some(EventClass::Intermediate)));
    }
}
