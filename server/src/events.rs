use serde_json::{json, Value};
use sqlx::SqlitePool;

use crate::cursor::{self, CursorInput};
use crate::db::{new_id, now_ms, now_ts};
use crate::error::sqlx_err;
use crate::model::*;
use crate::state::AppState;

/// Highest sequence this runtime has durably stored (used as the ack cursor base).
pub async fn max_seq(pool: &SqlitePool, runtime_id: &str) -> Result<i64, sqlx::Error> {
    let v: Option<i64> = sqlx::query_scalar("SELECT MAX(sequence) FROM session_events WHERE runtime_id = ?1")
        .bind(runtime_id)
        .fetch_one(pool)
        .await?;
    Ok(v.unwrap_or(0))
}

pub async fn stored_seqs_above(
    pool: &SqlitePool,
    runtime_id: &str,
    from: i64,
) -> Result<Vec<i64>, sqlx::Error> {
    let v: Vec<i64> = sqlx::query_scalar(
        "SELECT sequence FROM session_events WHERE runtime_id = ?1 AND sequence > ?2 ORDER BY sequence",
    )
    .bind(runtime_id)
    .bind(from)
    .fetch_all(pool)
    .await?;
    Ok(v)
}

pub async fn runtime_row(
    pool: &SqlitePool,
    runtime_id: &str,
) -> Result<Option<(String, i64, Option<i64>)>, sqlx::Error> {
    sqlx::query_as("SELECT installation_id, last_seq, gap_from FROM runtimes WHERE runtime_id = ?1")
        .bind(runtime_id)
        .fetch_optional(pool)
        .await
}

/// Session metadata upsert (`hello.active_session` / `event.session`).
#[allow(clippy::too_many_arguments)]
pub async fn upsert_session(
    pool: &SqlitePool,
    installation_id: &str,
    owner_user_id: i64,
    runtime_id: &str,
    m: &SessionMetaIn,
    set_active: bool,
) -> Result<String, sqlx::Error> {
    let existing: Option<(String, String)> = sqlx::query_as(
        "SELECT id, origin_hub_id FROM sessions WHERE installation_id = ?1 AND native_id = ?2",
    )
    .bind(installation_id)
    .bind(&m.native_id)
    .fetch_optional(pool)
    .await?;
    // One writer per session (federation): a replica row belongs to a peer
    // hub; only the peer link may feed it. A machine agent that somehow
    // resolves a replica is refused here rather than double-writing.
    if let Some((_, origin)) = existing.as_ref() {
        if !origin.is_empty() {
            return Err(sqlx::Error::Protocol(
                "replica session: owned by another hub".into(),
            ));
        }
    }
    let existing = existing.map(|(id, _)| id);
    let now = now_ts();
    let id = match existing {
        Some(id) => id,
        None => new_id("ss_"),
    };
    sqlx::query(
        "INSERT INTO sessions (id, installation_id, owner_user_id, native_id, native_path, name, cwd,
                               model, thinking_level, context_used, context_max, active_runtime_id,
                               updated_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13)
         ON CONFLICT(id) DO UPDATE SET
            native_path       = COALESCE(excluded.native_path, sessions.native_path),
            name              = COALESCE(excluded.name, sessions.name),
            cwd               = COALESCE(excluded.cwd, sessions.cwd),
            model             = COALESCE(excluded.model, sessions.model),
            thinking_level    = COALESCE(excluded.thinking_level, sessions.thinking_level),
            context_used      = COALESCE(excluded.context_used, sessions.context_used),
            context_max       = COALESCE(excluded.context_max, sessions.context_max),
            active_runtime_id = COALESCE(excluded.active_runtime_id, sessions.active_runtime_id),
            -- New agent activity means the session lives again: an erased
            -- (archived) session reappears in lists without user action.
            archived        = 0,
            updated_at        = excluded.updated_at",
    )
    .bind(&id)
    .bind(installation_id)
    .bind(owner_user_id)
    .bind(&m.native_id)
    .bind(&m.path)
    .bind(&m.name)
    .bind(&m.cwd)
    .bind(&m.model)
    .bind(&m.thinking_level)
    .bind(m.context_used)
    .bind(m.context_max)
    .bind(if set_active { Some(runtime_id) } else { None })
    .bind(&now)
    .execute(pool)
    .await?;
    // A subagent link announced by the parent may have been waiting for
    // exactly this row (the parent almost always speaks first).
    let pending: Option<(String, String, String)> = sqlx::query_as(
        "SELECT parent_session_id, agent_id, agent_type FROM pending_links
          WHERE installation_id = ?1 AND child_name = ?2",
    )
    .bind(installation_id)
    .bind(&m.name)
    .fetch_optional(pool)
    .await?;
    if let Some((pid, aid, atype)) = pending {
        sqlx::query("UPDATE sessions SET parent_session_id = ?1, agent_id = ?2, agent_type = ?3 WHERE id = ?4")
            .bind(&pid)
            .bind(&aid)
            .bind(&atype)
            .bind(&id)
            .execute(pool)
            .await?;
        sqlx::query("DELETE FROM pending_links WHERE installation_id = ?1 AND child_name = ?2")
            .bind(installation_id)
            .bind(&m.name)
            .execute(pool)
            .await?;
    }
    Ok(id)
}

/// Attach a session to its runtime (hello) or detach (disconnect).
pub async fn set_session_active(
    pool: &SqlitePool,
    installation_id: &str,
    native_id: &str,
    runtime_id: Option<&str>,
) -> Result<Vec<String>, sqlx::Error> {
    let ids: Vec<String> = sqlx::query_scalar(
        "SELECT id FROM sessions WHERE installation_id = ?1 AND native_id = ?2",
    )
    .bind(installation_id)
    .bind(native_id)
    .fetch_all(pool)
    .await?;
    for id in &ids {
        // Detaching (runtime_id = NULL) also clears busy: a disconnected
        // runtime cannot be generating, and a stale busy=1 held sessions in
        // the "running" state forever (observed with a torn-down subagent).
        sqlx::query(
            "UPDATE sessions SET active_runtime_id = ?1,
                busy = CASE WHEN ?1 IS NULL THEN 0 ELSE busy END,
                busy_stamp = CASE WHEN ?1 IS NULL THEN ?4 ELSE busy_stamp END,
                updated_at = ?2
              WHERE id = ?3",
        )
            .bind(runtime_id)
            .bind(now_ts())
            .bind(id)
            .bind(now_ms())
            .execute(pool)
            .await?;
    }
    Ok(ids)
}

/// Drop session registrations that never became real: a runtime that
/// disconnects without ever syncing an event or carrying a command (aborted
/// launch, instant exit, ghost from an interrupted resume) leaves an empty
/// row that only clutters the sidebar. Sessions with any history are never
/// touched, and this must run before `active_runtime_id` is cleared.
pub async fn drop_empty_sessions(pool: &SqlitePool, runtime_id: &str) -> u64 {
    sqlx::query(
        "DELETE FROM sessions WHERE active_runtime_id = ?1 AND archived = 0
           AND NOT EXISTS (SELECT 1 FROM session_events e WHERE e.session_id = sessions.id)
           AND NOT EXISTS (SELECT 1 FROM commands c WHERE c.session_id = sessions.id)",
    )
    .bind(runtime_id)
    .execute(pool)
    .await
    .unwrap_or_default()
    .rows_affected()
}

/// Cached session id for (installation, native) — see `AppState::session_ids`.
pub fn cached_session(st: &AppState, installation_id: &str, native_id: &str) -> Option<String> {
    st.session_ids
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .get(&(installation_id.to_string(), native_id.to_string()))
        .cloned()
}

pub fn remember_session(st: &AppState, installation_id: &str, native_id: &str, session_id: &str) {
    st.session_ids
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .insert(
            (installation_id.to_string(), native_id.to_string()),
            session_id.to_string(),
        );
}

/// Ingest one `event` frame. Returns the ack cursor to send back.
pub async fn ingest_event(
    st: &AppState,
    installation_id: &str,
    owner_user_id: i64,
    runtime_id: &str,
    frame: &EventIn,
) -> Result<i64, sqlx::Error> {
    let pool = &st.pool;
    let kind = frame
        .event
        .get("kind")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let class = match known_event_kind(&kind) {
        Some(c) => c,
        None => {
            tracing::debug!(kind, runtime_id, "unknown event kind dropped");
            return Ok(current_ack(pool, runtime_id).await?);
        }
    };

    // Resolve target session: explicit metadata (cached id, refreshed by the
    // hello upsert), else the runtime's active session.
    let session_id: Option<String> = if let Some(m) = frame.session.as_ref().filter(|m| m.native_id.is_some()) {
        let native = m.native_id.clone().unwrap_or_default();
        match cached_session(st, installation_id, &native) {
            Some(sid) => Some(sid),
            None => {
                let sid =
                    upsert_session(pool, installation_id, owner_user_id, runtime_id, m, true).await?;
                remember_session(st, installation_id, &native, &sid);
                Some(sid)
            }
        }
    } else if let Some((_, _, _)) = runtime_row(pool, runtime_id).await? {
        let native: Option<String> = sqlx::query_scalar(
            "SELECT native_id FROM sessions WHERE installation_id = ?1 AND active_runtime_id = ?2 LIMIT 1",
        )
        .bind(installation_id)
        .bind(runtime_id)
        .fetch_optional(pool)
        .await?;
        match native {
            Some(n) => {
                sqlx::query_as::<_, (String,)>(
                    "SELECT id FROM sessions WHERE installation_id = ?1 AND native_id = ?2",
                )
                .bind(installation_id)
                .bind(&n)
                .fetch_optional(pool)
                .await?
                .map(|r| r.0)
            }
            None => None,
        }
    } else {
        None
    };
    let session_id = match session_id {
        Some(s) => s,
        None => {
            tracing::warn!(runtime_id, seq = frame.seq, "event without resolvable session");
            return Ok(current_ack(pool, runtime_id).await?);
        }
    };

    // Contract payloads are flat on `event` (e.g. `{kind, message_id, role, text}`);
    // tolerate a nested `payload` object as well. Snapshots ride the same rule:
    // the extension spreads `messages` onto `event`, so a nested-only read here
    // once applied an *empty* snapshot and erased the whole transcript.
    let payload: Value = match frame.event.get("payload") {
        Some(p) if p.is_object() => {
            let mut m = p.as_object().cloned().unwrap_or_default();
            for (k, v) in frame.event.as_object().into_iter().flatten() {
                if !WIRE_ONLY_FIELDS.contains(&k.as_str()) && !m.contains_key(k) {
                    m.insert(k.clone(), v.clone());
                }
            }
            Value::Object(m)
        }
        _ => {
            let mut m = serde_json::Map::new();
            for (k, v) in frame.event.as_object().into_iter().flatten() {
                if !WIRE_ONLY_FIELDS.contains(&k.as_str()) {
                    m.insert(k.clone(), v.clone());
                }
            }
            Value::Object(m)
        }
    };

    if kind == "history.snapshot" {
        let cursor = current_ack(pool, runtime_id).await?;
        // Strict: a snapshot we cannot parse or that claims an empty history
        // must never touch a stored transcript. A silent erase is worse than
        // no sync - hold the cursor and let the server ask again.
        let snap: HistorySnapshot = match serde_json::from_value(payload.clone()) {
            Ok(s) => s,
            Err(e) => {
                tracing::warn!(runtime_id, error = %e, "malformed history.snapshot ignored");
                return Ok(cursor);
            }
        };
        let canonical_rows: i64 = sqlx::query_scalar(
            "SELECT COUNT(*) FROM session_events
              WHERE session_id = ?1 AND class = 'canonical'
                AND (kind LIKE 'message.%' OR kind LIKE 'tool.%')",
        )
        .bind(&session_id)
        .fetch_one(pool)
        .await?;
        if snap.messages.is_empty() && canonical_rows > 0 {
            tracing::warn!(runtime_id, canonical_rows, "empty history.snapshot would erase transcript; ignored");
            return Ok(cursor);
        }
        if frame.seq > cursor + MAX_HOLE && canonical_rows > 0 {
            // Far-ahead snapshots normally mean a desynchronized runtime;
            // applying them would silently drop the events in between. Allowed
            // when an explicit gap is open (loss acknowledged: the snapshot is
            // the sanctioned repair - refusing it deadlocks the runtime, since
            // the stalled canonical at the buffer head blocks every later one).
            let gap_open = runtime_row(pool, runtime_id).await?.and_then(|r| r.2).is_some();
            if !gap_open {
                tracing::warn!(runtime_id, seq = frame.seq, cursor, "snapshot refused: too far ahead");
                return Ok(cursor);
            }
        }
        let ack = apply_snapshot(
            st,
            installation_id,
            owner_user_id,
            runtime_id,
            &session_id,
            frame.seq,
            snap,
        )
        .await?;
        unerase_session(pool, &session_id).await?;
        // Browsers hold the replaced fragments: fan out the authoritative
        // snapshot itself so their transcripts rebuild from it in place.
        fanout_event(
            st,
            &session_id,
            runtime_id,
            frame.seq,
            "history.snapshot",
            EventClass::Canonical,
            &payload,
        )
        .await;
        return Ok(ack);
    }

    let has_gap = if kind == "history.gap" {
        Some(frame.seq)
    } else {
        None
    };

    let (last_seq, gap_from) = match runtime_row(pool, runtime_id).await? {
        Some((_, ls, g)) => (ls, g),
        None => (0, None),
    };
    // The cursor base is the highest *contiguous* ack, not MAX(sequence): an
    // out-of-order buffer above the cursor must never be acknowledged early.
    // Snapshots are stored in a reserved band, so the live cursor (and the
    // forward walk over stored rows) must stay below it.
    let base = last_seq.min(live_cursor_cap(SNAPSHOT_SEQ_BAND));
    let above: Vec<i64> = stored_seqs_above(pool, runtime_id, base)
        .await?
        .into_iter()
        .take_while(|s| *s < SNAPSHOT_SEQ_BAND)
        .collect();

    // Durable insert first: ack is only ever sent after a commit.
    // Only genuinely new rows are fanned out and counted as an update.
    let message_id = frame.event.get("message_id").and_then(|v| v.as_str()).map(String::from);
    let tool_call_id = frame.event.get("tool_call_id").and_then(|v| v.as_str()).map(String::from);
    // tool.update is progress state, not history: rewrite one row per
    // (session, runtime, tool call) in place. Agent tools fire ~12 updates/s;
    // appending them wrote tens of thousands of dead rows per subagent run.
    let mut inserted = false;
    let mut coalesced = false;
    // key: Some(Some(tool_call)) rewrites per tool call; Some(None) rewrites
    // one row per (session, runtime) - that is agent.queue's key.
    let state_key: Option<Option<&str>> = match kind.as_str() {
        "tool.update" => tool_call_id.as_deref().map(Some),
        "agent.queue" | "agent.commands" => Some(None),
        _ => None,
    };
    if let Some(key) = state_key {
        let r = sqlx::query(
            "UPDATE session_events SET sequence = ?1, payload = ?2, created_at = ?3
              WHERE session_id = ?4 AND runtime_id = ?5 AND kind = ?6
                AND ((?7 IS NOT NULL AND tool_call_id = ?7)
                  OR (?7 IS NULL AND tool_call_id IS NULL))",
        )
        .bind(frame.seq)
        .bind(payload.to_string())
        .bind(now_ts())
        .bind(&session_id)
        .bind(runtime_id)
        .bind(&kind)
        .bind(key)
        .execute(pool)
        .await?;
        if r.rows_affected() > 0 {
            inserted = true;
            coalesced = true;
        }
    }
    if !coalesced {
        inserted = sqlx::query(
            "INSERT OR IGNORE INTO session_events
               (session_id, runtime_id, sequence, kind, class, payload, message_id, tool_call_id)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
        )
        .bind(&session_id)
        .bind(runtime_id)
        .bind(frame.seq)
        .bind(&kind)
        .bind(class.as_str())
        .bind(payload.to_string())
        .bind(&message_id)
        .bind(&tool_call_id)
        .execute(pool)
        .await?
            .rows_affected()
            > 0;
    }

    // Live-path presence, mirroring the chain ingest: pre-chain bundles sent
    // agent.state as plain event frames, and this path silently dropped them
    // (only the chain path stamped the gauge). Stamps are optional here -
    // absent ones fall back to receive time.
    if kind == "agent.state" {
        // v3: one gauge engine, one LWW rule. Absent stamps default to live
        // receive time (old bundles); NON-numeric stamps are rejected - the
        // bug50 wedge began with exactly that payload.
        let stamp = payload.get("stamp");
        if stamp.is_none() {
            crate::gauge::set_gauge(pool, &session_id, "busy", Some(&now_ms().into()), &payload, Some(runtime_id)).await;
        } else {
            crate::gauge::set_gauge(pool, &session_id, "busy", Some(stamp.unwrap()), &payload, Some(runtime_id)).await;
        }
    }
    if kind == "agent.queue" {
        save_queue_gauge(pool, &session_id, &payload, runtime_id).await;
    }

    let out = cursor::ingest(&CursorInput::new(base, frame.seq, gap_from, has_gap, &above));
    // Every event is answered so the extension can retire it from the outbox;
    // holding the cursor (not the ack frame) is what signals an unresolved gap.
    if out.stale {
        tracing::debug!(runtime_id, seq = frame.seq, cursor = out.last_seq, "non-contiguous event stored");
    }
    if let Some(g) = out.gap_from {
        if Some(g) != gap_from {
            sqlx::query("UPDATE runtimes SET gap_from = ?1 WHERE runtime_id = ?2")
                .bind(g)
                .bind(runtime_id)
                .execute(pool)
                .await?;
        }
    } else if gap_from.is_some() && out.gap_resolved {
        sqlx::query("UPDATE runtimes SET gap_from = NULL WHERE runtime_id = ?1")
            .bind(runtime_id)
            .execute(pool)
            .await?;
    }
    if out.last_seq != last_seq {
        sqlx::query("UPDATE runtimes SET last_seq = ?1 WHERE runtime_id = ?2")
            .bind(out.last_seq)
            .bind(runtime_id)
            .execute(pool)
            .await?;
    }
    if out.new_gap {
        // A snapshot may only be requested once per open gap: `snapshot.request`
        // is otherwise re-sent from `hello.ok` on reconnect.
        tracing::warn!(runtime_id, gap_from = ?out.gap_from, "event gap detected");
        crate::dispatch::send_to_runtime(st, installation_id, runtime_id, &snapshot_request("gap"));
    }
    if !inserted {
        tracing::debug!(runtime_id, seq = frame.seq, "duplicate event ignored");
    }

    if inserted {
        fanout_event(st, &session_id, runtime_id, frame.seq, &kind, class, &payload).await;
        apply_session_meta(st, &session_id, &kind, &payload).await;
        apply_session_link(st, &session_id, &kind, &payload).await;
        // An erased (archived-away) session re-pops the moment the agent
        // reports real activity for it again. Runs before the summary
        // broadcast below so browsers see archived=false immediately.
        if matches!(class, EventClass::Canonical) {
            unerase_session(pool, &session_id).await?;
        }
        if kind == "message.end" {
            if let Some(cmd_id) = payload.get("command_id").and_then(|v| v.as_str()) {
                crate::dispatch::complete_by_tag(st, cmd_id).await;
            } else if payload.get("role").and_then(|v| v.as_str()) == Some("user") {
                // No tag (old extensions, chain-shaped rows): consumed text =
                // proof the prompt was taken.
                if let Some(t) = payload.get("text").and_then(|v| v.as_str()) {
                    crate::dispatch::complete_prompt_by_text(st, &session_id, t).await;
                }
            }
        }
        // Session-summary re-derivation is expensive (~6 queries). Transient
        // deltas do not change it; the `session.event` frame alone updates the
        // conversation view.
        if matches!(class, EventClass::Canonical) || kind == "session.meta" {
            broadcast_session(st, &session_id).await;
        }
    }
    if kind == "agent.queue" {
        coalesce_queue_rows(pool, &session_id).await;
    }
    Ok(out.last_seq)
}

fn snapshot_request(reason: &str) -> Value {
    json!({ "v": 1, "type": "snapshot.request", "reason": reason })
}

/// Erased sessions become visible again on new agent activity. No-op when the
/// session is not archived, so the hot path stays a cheap indexed no-match.
pub async fn unerase_session(pool: &SqlitePool, session_id: &str) -> Result<(), sqlx::Error> {
    sqlx::query("UPDATE sessions SET archived = 0 WHERE id = ?1 AND archived = 1")
        .bind(session_id)
        .execute(pool)
        .await?;
    Ok(())
}

async fn current_ack(pool: &SqlitePool, runtime_id: &str) -> Result<i64, sqlx::Error> {
    let v: Option<i64> = sqlx::query_scalar("SELECT last_seq FROM runtimes WHERE runtime_id = ?1")
        .bind(runtime_id)
        .fetch_optional(pool)
        .await?;
    Ok(v.unwrap_or(0))
}

async fn fanout_event(
    st: &AppState,
    session_id: &str,
    runtime_id: &str,
    seq: i64,
    kind: &str,
    class: EventClass,
    payload: &Value,
) {
    let id = sqlx::query_scalar::<_, i64>("SELECT id FROM session_events WHERE runtime_id = ?1 AND sequence = ?2")
        .bind(runtime_id)
        .bind(seq)
        .fetch_optional(&st.pool)
        .await
        .unwrap_or(None)
        .unwrap_or(0);
    fanout_row(st, session_id, id, seq, kind, class, payload).await;
}

/// Fan out one already-persisted row. `id` is the session_events row id: the
/// browser cursors paginate on it, so synthesized rows (chain) must pass
/// their real id, not 0.
pub async fn fanout_row(
    st: &AppState,
    session_id: &str,
    id: i64,
    sequence: i64,
    kind: &str,
    class: EventClass,
    payload: &Value,
) {
    fanout_row_batched(st, session_id, id, sequence, kind, class, payload, None).await;
}

/// `batch`: rows that landed in the same chain push; browsers apply them as
/// a unit (shared `replaces` list). None = standalone row.
pub async fn fanout_row_batched(
    st: &AppState,
    session_id: &str,
    id: i64,
    sequence: i64,
    kind: &str,
    class: EventClass,
    payload: &Value,
    batch: Option<Vec<Value>>,
) {
    let owner: Option<i64> = sqlx::query_scalar("SELECT owner_user_id FROM sessions WHERE id = ?1")
        .bind(session_id)
        .fetch_optional(&st.pool)
        .await
        .unwrap_or(None);
    let ev = EventOut {
        id,
        session_id: session_id.to_string(),
        sequence,
        kind: kind.to_string(),
        class: class.as_str().to_string(),
        payload: payload.clone(),
        created_at: now_ts(),
        batch,
    };
    st.fanout.publish(FanMsg::Event {
        owner,
        event: ev,
    });
}

/// `session.meta` / `agent.state` maintenance.
async fn apply_session_meta(st: &AppState, session_id: &str, kind: &str, payload: &Value) {
    if kind != "session.meta" {
        return;
    }
    let g = |k: &str| payload.get(k).and_then(|v| v.as_str()).map(|s| s.to_string());
    let gi = |k: &str| payload.get(k).and_then(|v| v.as_i64());
    let _ = sqlx::query(
        "UPDATE sessions SET
            name           = COALESCE(?1, name),
            model          = COALESCE(?2, model),
            thinking_level = COALESCE(?3, thinking_level),
            cwd            = COALESCE(?4, cwd),
            context_used   = COALESCE(?5, context_used),
            context_max    = COALESCE(?6, context_max),
            updated_at     = ?7
         WHERE id = ?8",
    )
    .bind(g("name"))
    .bind(g("model"))
    .bind(g("thinking_level"))
    .bind(g("cwd"))
    .bind(gi("context_used"))
    .bind(gi("context_max"))
    .bind(now_ts())
    .bind(session_id)
    .execute(&st.pool)
    .await
    .map_err(sqlx_err);
}

/// `session.link` (docs: pi-subagents bridge): the parent runtime tells the
/// hub which of its Agent-tool children it just spawned. Children report to
/// the hub independently (pi loads pi-hub inside them too) under the session
/// name `<type>#<agent_id[0..8]>` - a deterministic join key, so the link is
/// pure server-side bookkeeping on the sessions table. The event row itself
/// is intermediate scratch; if the child has not announced itself yet the
/// link parks in pending_links until upsert_session sweeps it.
async fn apply_session_link(st: &AppState, parent_session_id: &str, kind: &str, payload: &Value) {
    if kind != "session.link" {
        return;
    }
    let Some(agent) = payload.get("agent") else { return };
    let name = agent.get("name").and_then(|v| v.as_str()).unwrap_or("");
    let agent_id = agent.get("id").and_then(|v| v.as_str()).unwrap_or("");
    let agent_type = agent.get("type").and_then(|v| v.as_str()).unwrap_or("");
    let agent_status = agent.get("status").and_then(|v| v.as_str()).unwrap_or("").to_string();
    if name.is_empty() || agent_id.is_empty() || parent_session_id.is_empty() {
        return;
    }
    let installation: Option<String> =
        sqlx::query_scalar("SELECT installation_id FROM sessions WHERE id = ?1")
            .bind(parent_session_id)
            .fetch_optional(&st.pool)
            .await
            .unwrap_or(None);
    let Some(installation) = installation else { return };
    let child: Option<String> = sqlx::query_scalar(
        "SELECT id FROM sessions WHERE installation_id = ?1 AND name = ?2 AND id != ?3
          ORDER BY updated_at DESC LIMIT 1",
    )
    .bind(&installation)
    .bind(name)
    .bind(parent_session_id)
    .fetch_optional(&st.pool)
    .await
    .unwrap_or(None);
    match child {
        Some(cid) => {
            let _ = sqlx::query(
                "UPDATE sessions SET parent_session_id = ?1, agent_id = ?2, agent_type = ?3, updated_at = ?4,
                    busy = CASE WHEN ?6 IN ('completed', 'failed') THEN 0 ELSE busy END
                  WHERE id = ?5",
            )
            .bind(parent_session_id)
            .bind(agent_id)
            .bind(agent_type)
            .bind(now_ts())
            .bind(&cid)
            .bind(&agent_status)
            .execute(&st.pool)
            .await;
            let _ = sqlx::query("DELETE FROM pending_links WHERE installation_id = ?1 AND child_name = ?2")
                .bind(&installation)
                .bind(name)
                .execute(&st.pool)
                .await;
            // sidebar refresh: the child summary now carries the lineage
            broadcast_session(st, &cid).await;
        }
        None => {
            let _ = sqlx::query(
                "INSERT OR REPLACE INTO pending_links
                   (child_name, installation_id, parent_session_id, agent_id, agent_type, created_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
            )
            .bind(name)
            .bind(&installation)
            .bind(parent_session_id)
            .bind(agent_id)
            .bind(agent_type)
            .bind(now_ts())
            .execute(&st.pool)
            .await;
        }
    }
}

async fn broadcast_session(st: &AppState, session_id: &str) {
    if let Some(summary) = crate::http::session_summary(st, session_id).await.ok() {
        let owner: Option<i64> = sqlx::query_scalar("SELECT owner_user_id FROM sessions WHERE id = ?1")
            .bind(session_id)
            .fetch_optional(&st.pool)
            .await
            .unwrap_or(None);
        st.fanout.publish(FanMsg::Session {
            owner,
            session: summary,
        });
    }
}

/// Wire envelope fields: they classify the row but are not payload content.
const WIRE_ONLY_FIELDS: &[&str] = &["kind", "class", "seq", "payload"];

/// Highest live sequence that cannot collide with the snapshot band.
pub const fn live_cursor_cap(band: i64) -> i64 {
    band - 1
}

/// Synthesized snapshot rows live in a reserved band so the authoritative
/// transcript can replace the projection without acknowledging sequences the
/// agent has not confirmed; the ack cursor itself stays at the contiguous one.
pub const SNAPSHOT_SEQ_BAND: i64 = 1_000_000;

/// `history.snapshot` is the authoritative transcript: replace all canonical
/// `message.*` / `tool.*` events with synthesized ones, then reset the cursor
/// baseline so canonical replay is idempotent.
/// A snapshot may only be applied within one buffer window of the cursor.
const MAX_HOLE: i64 = 64;

pub async fn apply_snapshot(
    st: &AppState,
    installation_id: &str,
    owner_user_id: i64,
    runtime_id: &str,
    session_id: &str,
    frame_seq: i64,
    snap: HistorySnapshot,
) -> Result<i64, sqlx::Error> {

    sqlx::query(
        "DELETE FROM session_events
          WHERE session_id = ?1 AND class = 'canonical'
            AND (kind LIKE 'message.%' OR kind LIKE 'tool.%')",
    )
    .bind(session_id)
    .execute(&st.pool)
    .await?;

    let cursor: i64 = runtime_row(&st.pool, runtime_id)
        .await?
        .map(|(_, ls, _)| ls)
        .unwrap_or(0);
    let mut seq = SNAPSHOT_SEQ_BAND + cursor;
    for (idx, m) in snap.messages.iter().enumerate() {
        seq += 1;
        let (kind, payload) = match m.role.as_str() {
            "tool" => (
                "tool.end",
                json!({
                    "tool_call_id": m.tool_call_id.clone().unwrap_or_else(|| format!("hist_{idx}")),
                    "message_id": format!("hist_{idx}"),
                    "name": m.name.clone().unwrap_or_default(),
                    "is_error": m.is_error.unwrap_or(false),
                    "output": m.text,
                    "args": m.args_summary,
                    "source": null,
                    "history": true
                }),
            ),
            role => (
                "message.end",
                json!({
                    "message_id": format!("hist_{idx}"),
                    "role": role,
                    "text": m.text,
                    "thinking": m.thinking,
                    "source": null,
                    "history": true
                }),
            ),
        };
            sqlx::query(
                "INSERT OR IGNORE INTO session_events (session_id, runtime_id, sequence, kind, class, payload)
                 VALUES (?1, ?2, ?3, ?4, 'canonical', ?5)",
            )
            .bind(session_id)
            .bind(runtime_id)
            .bind(seq)
            .bind(kind)
            .bind(payload.to_string())
            .execute(&st.pool)
            .await?;
    }

    // The loss marker is consumed: the gap is repaired and the *live* ingest
    // cursor advances past the snapshot, so canonical replay after the snapshot
    // is idempotent. Synthesized rows live in the reserved band (UNIQUE
    // (runtime_id, sequence) cannot collide with live sequences).
    let ack_seq = frame_seq.min(live_cursor_cap(SNAPSHOT_SEQ_BAND));
    sqlx::query("UPDATE runtimes SET last_seq = ?1, gap_from = NULL WHERE runtime_id = ?2")
        .bind(ack_seq)
        .bind(runtime_id)
        .execute(&st.pool)
        .await?;
    let _ = sqlx::query("INSERT INTO meta (key, value) VALUES (?1, ?2) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
        .bind(format!("snapshot_baseline.{runtime_id}"))
        .bind(seq.to_string())
        .execute(&st.pool)
        .await;
    // Ack within the live sequence range: the synthesized band rows are
    // server-side only. Acking the band cursor would jump the extension's
    // cursor past the live stream and make every later hello look desynced.
    crate::dispatch::send_to_runtime(
        st,
        installation_id,
        runtime_id,
        &json!({"v": 1, "type": "event.ack", "runtime_id": runtime_id, "seq": ack_seq}),
    );
    tracing::info!(
        runtime_id,
        session_id,
        messages = snap.messages.len(),
        cursor = ack_seq,
        "history snapshot applied"
    );
    let _ = owner_user_id;
    broadcast_session(st, session_id).await;
    // The caller acks with this value: return the new live cursor, never a
    // sequence inside the reserved snapshot band.
    Ok(ack_seq)
}

/// Highest contiguous durable cursor for a runtime (hello.ok.last_seq).
pub async fn durable_cursor(pool: &SqlitePool, runtime_id: &str) -> Result<i64, sqlx::Error> {
    current_ack(pool, runtime_id).await
}

/// Test-only: number of stored event rows for a session.
pub async fn event_count(pool: &SqlitePool, session_id: &str) -> i64 {
    sqlx::query_scalar("SELECT COUNT(*) FROM session_events WHERE session_id = ?1")
        .bind(session_id)
        .fetch_one(pool)
        .await
        .unwrap_or(0)
}

/// Prune transient (intermediate/presence) events: older than N hours or more
/// than `max_rows` rows per session.
pub async fn retention_prune(st: &AppState) {
    let cutoff = crate::db::ts_minus_secs(st.cfg.retention_hours.saturating_mul(3600));
    let r = sqlx::query(
        "DELETE FROM session_events WHERE class IN ('intermediate','presence') AND created_at < ?1",
    )
    .bind(&cutoff)
    .execute(&st.pool)
    .await;
    let r2 = sqlx::query(
        "DELETE FROM session_events WHERE class IN ('intermediate','presence') AND id IN (
             SELECT id FROM (
               SELECT id, ROW_NUMBER() OVER (PARTITION BY session_id ORDER BY id DESC) AS rn
                 FROM session_events WHERE class IN ('intermediate','presence')
             ) WHERE rn > ?1
         )",
    )
    .bind(st.cfg.retention_max_rows)
    .execute(&st.pool)
    .await;
    match (r, r2) {
        (Ok(a), Ok(b)) => {
            let n = a.rows_affected() + b.rows_affected();
            if n > 0 {
                tracing::info!(pruned = n, "retention prune");
            }
        }
        (a, b) => {
            if let Err(e) = a.and(b) {
                tracing::warn!(error = %e, "retention prune failed");
            }
        }
    }
}

/// Opt-in graveyard sweep: sessions with no event for `days` and not busy
/// leave the live list. Nothing is deleted - archived is a visibility bit
/// the sidebar can flip back - which is why this may run unattended while
/// the event GC above is the one that must never touch canonical rows.
pub async fn auto_archive(pool: &SqlitePool, days: i64) {
    if days <= 0 {
        return;
    }
    let cutoff = crate::db::ts_minus_secs(days.saturating_mul(86_400));
    let r = sqlx::query(
        "UPDATE sessions SET archived = 1
         WHERE archived = 0 AND COALESCE(busy, 0) = 0
           AND COALESCE((SELECT MAX(created_at) FROM session_events e
                          WHERE e.session_id = sessions.id), updated_at) < ?1",
    )
    .bind(&cutoff)
    .execute(pool)
    .await;
    if let Ok(r) = r {
        if r.rows_affected() > 0 {
            tracing::info!(archived = r.rows_affected(), "auto-archive");
        }
    }
}

/// Create/refresh a runtime row on hello. The extension bundle digest and pi
/// version ride hello (docs/internal-contract.md) - persisting them makes
/// "which machine still runs a stale bundle" answerable with one SELECT.
/// The queue digest is an LWW gauge like busy: the hub remembers the newest
/// one per session so a cold reader sees the queue even when the extension's
/// stamp rode a flap (intermediates drop first under outbox pressure) or the
/// emitting process predates the mirror. Readers only see it while busy -
/// pi drains its queue while settling, so queued text on an idle session is
/// stale by definition.
async fn save_queue_gauge(pool: &SqlitePool, session_id: &str, payload: &Value, runtime_id: &str) {
    crate::gauge::set_gauge(pool, session_id, "queue", payload.get("stamp"), payload, Some(runtime_id)).await;
}

/// v3: exactly one agent.queue row survives per session - the newest stamp,
/// ties to the newest row. A gauge does not leave a sediment trail; a
/// transcript that renders a digest the engine already replaced is how the
/// #51 class of bugs reaches the user. Run AFTER the row for this frame was
/// stored, or the incoming row outruns its own sweep.
pub async fn coalesce_queue_rows(pool: &SqlitePool, session_id: &str) {
    let _ = sqlx::query(
        "DELETE FROM session_events
          WHERE session_id = ?1 AND kind = 'agent.queue'
            AND (
              -- below the live gauge stamp: a digest the engine already
              -- replaced (including rows an arrival-ordering supersede just
              -- wrote over the good one)
              (json_extract(payload, '$.stamp') IS NOT NULL
                AND json_extract(payload, '$.stamp')
                    < coalesce((SELECT queue_stamp FROM sessions WHERE id = ?1), -1))
              -- or simply surplus: only the newest-stamp row renders
              OR id <> (SELECT id FROM session_events
                          WHERE session_id = ?1 AND kind = 'agent.queue'
                          ORDER BY coalesce(json_extract(payload, '$.stamp'), -1) DESC, id DESC
                          LIMIT 1)
            )",
    )
    .bind(session_id)
    .execute(pool)
    .await;
}

pub async fn ensure_runtime(
    pool: &SqlitePool,
    runtime_id: &str,
    installation_id: &str,
    epoch: i64,
    capabilities: &[String],
    extension_version: Option<&str>,
    pi_version: Option<&str>,
) -> Result<(), sqlx::Error> {
    sqlx::query(
        "INSERT INTO runtimes (runtime_id, installation_id, epoch, capabilities, connected_at, extension_version, pi_version)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
         ON CONFLICT(runtime_id) DO UPDATE SET
            epoch = excluded.epoch,
            capabilities = excluded.capabilities,
            connected_at = excluded.connected_at,
            extension_version = COALESCE(excluded.extension_version, runtimes.extension_version),
            pi_version = COALESCE(excluded.pi_version, runtimes.pi_version),
            disconnected_at = NULL",
    )
    .bind(runtime_id)
    .bind(installation_id)
    .bind(epoch)
    .bind(serde_json::to_string(capabilities).unwrap_or_else(|_| "[]".into()))
    .bind(now_ts())
    .bind(extension_version)
    .bind(pi_version)
    .execute(pool)
    .await?;
    Ok(())
}



/// Chain-mode ingest (docs/sync-diff-design.md). Live streaming rows are
/// scratch UX: inserted for the browser and for command tags, then superseded
/// by chain application. There is deliberately NO cursor, NO gap table and NO
/// snapshot machinery here - every event frame is acked immediately because
/// durability lives in the entry chain, not in the transport.
pub async fn ingest_event_chain(
    st: &AppState,
    installation_id: &str,
    owner_user_id: i64,
    runtime_id: &str,
    frame: &EventIn,
) -> Result<i64, sqlx::Error> {
    let pool = &st.pool;
    let kind = frame
        .event
        .get("kind")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let class = match known_event_kind(&kind) {
        Some(c) => c,
        None => {
            tracing::debug!(kind, runtime_id, "unknown event kind dropped");
            return Ok(frame.seq);
        }
    };

    // Session resolution: explicit frame metadata first (the hello upsert is
    // authoritative for the active session, so native_id -> sid is cached).
    let session_id: Option<String> = if let Some(m) = frame.session.as_ref().filter(|m| m.native_id.is_some()) {
        let native = m.native_id.clone().unwrap_or_default();
        match cached_session(st, installation_id, &native) {
            Some(sid) => Some(sid),
            None => {
                let sid = upsert_session(pool, installation_id, owner_user_id, runtime_id, m, true).await?;
                remember_session(st, installation_id, &native, &sid);
                Some(sid)
            }
        }
    } else {
        sqlx::query_scalar(
            "SELECT id FROM sessions WHERE installation_id = ?1 AND active_runtime_id = ?2 LIMIT 1",
        )
        .bind(installation_id)
        .bind(runtime_id)
        .fetch_optional(pool)
        .await?
    };
    let session_id = match session_id {
        Some(s) => s,
        None => {
            tracing::warn!(runtime_id, seq = frame.seq, "chain-mode event without resolvable session");
            return Ok(frame.seq);
        }
    };

    let payload: Value = match frame.event.get("payload") {
        Some(p) if p.is_object() => {
            let mut m = p.as_object().cloned().unwrap_or_default();
            for (k, v) in frame.event.as_object().into_iter().flatten() {
                if !WIRE_ONLY_FIELDS.contains(&k.as_str()) && !m.contains_key(k) {
                    m.insert(k.clone(), v.clone());
                }
            }
            Value::Object(m)
        }
        _ => {
            let mut m = serde_json::Map::new();
            for (k, v) in frame.event.as_object().into_iter().flatten() {
                if !WIRE_ONLY_FIELDS.contains(&k.as_str()) {
                    m.insert(k.clone(), v.clone());
                }
            }
            Value::Object(m)
        }
    };

    // Presence is stamped and authoritative: latest stamp wins regardless of
    // delivery order (the old row-order guess is what made the web badge lie).
    if kind == "agent.state" {
        // Chain-replayed presence must carry its original stamp: replayed
        // entries without one stay inert rather than outranking live state.
        if let Some(stamp) = payload.get("stamp") {
            crate::gauge::set_gauge(pool, &session_id, "busy", Some(stamp), &payload, Some(runtime_id)).await;
        }
    }

    if kind == "agent.queue" {
        save_queue_gauge(pool, &session_id, &payload, runtime_id).await;
    }

    let message_id = payload.get("message_id").and_then(|v| v.as_str()).map(String::from);
    let tool_call_id = payload.get("tool_call_id").and_then(|v| v.as_str()).map(String::from);
    // tool.update is progress state, not history: one row per (session,
    // runtime, tool call), rewritten in place (enforced by a partial unique
    // index). Agent tools fire ~12 updates/s; appending them wrote tens of
    // thousands of dead rows per subagent run.
    let mut inserted = false;
    let mut coalesced = false;
    // key: Some(Some(tool_call)) rewrites per tool call; Some(None) rewrites
    // one row per (session, runtime) - that is agent.queue's key.
    let state_key: Option<Option<&str>> = match kind.as_str() {
        "tool.update" => tool_call_id.as_deref().map(Some),
        "agent.queue" | "agent.commands" => Some(None),
        _ => None,
    };
    if let Some(key) = state_key {
        let r = sqlx::query(
            "UPDATE session_events SET sequence = ?1, payload = ?2, created_at = ?3
              WHERE session_id = ?4 AND runtime_id = ?5 AND kind = ?6
                AND ((?7 IS NOT NULL AND tool_call_id = ?7)
                  OR (?7 IS NULL AND tool_call_id IS NULL))",
        )
        .bind(frame.seq)
        .bind(payload.to_string())
        .bind(now_ts())
        .bind(&session_id)
        .bind(runtime_id)
        .bind(&kind)
        .bind(key)
        .execute(pool)
        .await?;
        if r.rows_affected() > 0 {
            inserted = true;
            coalesced = true;
        }
    }
    if !coalesced {
        inserted = sqlx::query(
            "INSERT OR IGNORE INTO session_events
               (session_id, runtime_id, sequence, kind, class, payload, message_id, tool_call_id)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
        )
        .bind(&session_id)
        .bind(runtime_id)
        .bind(frame.seq)
        .bind(&kind)
        .bind(class.as_str())
        .bind(payload.to_string())
        .bind(&message_id)
        .bind(&tool_call_id)
        .execute(pool)
        .await?
            .rows_affected()
            > 0;
    }

    if inserted {
        fanout_event(st, &session_id, runtime_id, frame.seq, &kind, class, &payload).await;
        apply_session_meta(st, &session_id, &kind, &payload).await;
        apply_session_link(st, &session_id, &kind, &payload).await;
        if matches!(class, EventClass::Canonical) {
            unerase_session(pool, &session_id).await?;
        }
        if kind == "message.end" {
            if let Some(cmd_id) = payload.get("command_id").and_then(|v| v.as_str()) {
                crate::dispatch::complete_by_tag(st, cmd_id).await;
            } else if payload.get("role").and_then(|v| v.as_str()) == Some("user") {
                if let Some(t) = payload.get("text").and_then(|v| v.as_str()) {
                    crate::dispatch::complete_prompt_by_text(st, &session_id, t).await;
                }
            }
        }
        if matches!(class, EventClass::Canonical) || kind == "session.meta" {
            broadcast_session(st, &session_id).await;
        }
    }
    if kind == "agent.queue" {
        coalesce_queue_rows(pool, &session_id).await;
    }
    Ok(frame.seq)
}

#[cfg(test)]
mod snapshot_tests {
    use super::*;
    use serde_json::json;

    async fn state() -> AppState {
        let dir = std::env::temp_dir().join(format!("pihub-snap-{}", crate::db::new_id("")));
        std::fs::create_dir_all(&dir).unwrap();
        let db = dir.join("test.db");
        let cfg = crate::config::Config {
            database_url: format!("sqlite://{}?mode=rwc", db.display()),
            max_conn: 1,
            ..Default::default()
        };
        let st = AppState::build(cfg).await.unwrap();
        sqlx::query(
            "INSERT INTO users (id, username, email, password_hash, role)
             VALUES (1, 'u', 'u@example.com', 'x', 'admin')",
        )
        .execute(&st.pool)
        .await
        .unwrap();
        sqlx::query("INSERT INTO installations (id, user_id) VALUES ('inst_a', 1)")
            .execute(&st.pool)
            .await
            .unwrap();
        ensure_runtime(&st.pool, "rt_a", "inst_a", 1, &[], None, None).await.unwrap();
        st
    }

    #[tokio::test]
    async fn empty_session_registration_dies_with_its_runtime() {
        let st = state().await;
        sqlx::query(
            "INSERT INTO sessions (id, installation_id, owner_user_id, native_id, active_runtime_id)
             VALUES ('ss_ghost', 'inst_a', 1, 'native-ghost', 'rt_a')",
        )
        .execute(&st.pool)
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO sessions (id, installation_id, owner_user_id, native_id, active_runtime_id)
             VALUES ('ss_real', 'inst_a', 1, 'native-real', 'rt_a')",
        )
        .execute(&st.pool)
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO session_events (session_id, runtime_id, sequence, kind, class, payload, created_at)
             VALUES ('ss_real', 'rt_a', 1, 'message.end', 'canonical', '{\"role\":\"user\",\"text\":\"hi\"}', '2026-01-01T00:00:00Z')",
        )
        .execute(&st.pool)
        .await
        .unwrap();
        assert_eq!(drop_empty_sessions(&st.pool, "rt_a").await, 1);
        let left: Vec<String> = sqlx::query_scalar("SELECT id FROM sessions ORDER BY id")
            .fetch_all(&st.pool)
            .await
            .unwrap();
        assert_eq!(left, vec!["ss_real".to_string()]);
    }

    fn ev(runtime: &str, seq: i64, event: Value) -> EventIn {
        EventIn {
            v: Some(1),
            runtime_id: runtime.to_string(),
            seq,
            session: Some(SessionMetaIn {
                native_id: Some("native-a".into()),
                path: None,
                name: None,
                cwd: Some("/tmp".into()),
                model: None,
                thinking_level: None,
                context_used: None,
                context_max: None,
            }),
            event,
        }
    }

    async fn canonical_texts(st: &AppState) -> Vec<String> {
        sqlx::query_scalar(
            "SELECT json_extract(payload, '$.text') FROM session_events
              WHERE session_id = (SELECT id FROM sessions WHERE native_id = 'native-a')
                AND class = 'canonical' AND (kind LIKE 'message.%' OR kind LIKE 'tool.%')
              ORDER BY sequence",
        )
        .fetch_all(&st.pool)
        .await
        .unwrap()
    }

    #[tokio::test]
    async fn activity_after_erase_reappears_session() {
        let st = state().await;
        ingest_event(
            &st,
            "inst_a",
            1,
            "rt_a",
            &ev("rt_a", 1, json!({"kind":"message.end","class":"canonical","message_id":"m1","role":"user","text":"first"})),
        )
        .await
        .unwrap();
        let sid: String = sqlx::query_scalar("SELECT id FROM sessions WHERE native_id = 'native-a'")
            .fetch_one(&st.pool)
            .await
            .unwrap();
        // Erased: the row is archived away from the default list.
        sqlx::query("UPDATE sessions SET archived = 1 WHERE id = ?1")
            .bind(&sid)
            .execute(&st.pool)
            .await
            .unwrap();
        // New agent activity must bring it back without user action.
        ingest_event(
            &st,
            "inst_a",
            1,
            "rt_a",
            &ev("rt_a", 2, json!({"kind":"message.end","class":"canonical","message_id":"m2","role":"assistant","text":"second"})),
        )
        .await
        .unwrap();
        let archived: i64 = sqlx::query_scalar("SELECT archived FROM sessions WHERE id = ?1")
            .bind(&sid)
            .fetch_one(&st.pool)
            .await
            .unwrap();
        assert_eq!(archived, 0, "agent activity must re-pop an erased session");
        assert_eq!(canonical_texts(&st).await, ["first".to_string(), "second".to_string()]);
    }

    #[tokio::test]
    async fn agent_commands_snapshots_coalesce_to_one_row() {
        let st = state().await;
        for (seq, cmds) in [
            (30i64, r#"[{"name":"deploy","description":"ship it"}]"#),
            (31, r#"[{"name":"deploy","description":"ship it"},{"name":"review","description":"pr flow"}]"#),
        ] {
            let event: Value = serde_json::from_str(&format!(
                r#"{{"kind":"agent.commands","class":"intermediate","digest":"d{seq}","commands":{cmds}}}"#
            ))
            .unwrap();
            ingest_event(&st, "inst_a", 1, "rt_a", &ev("rt_a", seq, event))
                .await
                .unwrap();
        }
        let (rows, last): (i64, String) = sqlx::query_as(
            "SELECT COUNT(*), MAX(payload) FROM session_events WHERE kind = 'agent.commands'",
        )
        .fetch_one(&st.pool)
        .await
        .unwrap();
        assert_eq!(rows, 1);
        assert!(last.contains("review"), "latest registry applied: {last}");
    }

    #[tokio::test]
    async fn subagent_links_resolve_in_either_order() {
        let st = state().await;
        let frame = |seq: i64, native: &str, name: Option<&str>, event: Value| EventIn {
            v: Some(1),
            runtime_id: "rt_a".into(),
            seq,
            session: Some(SessionMetaIn {
                native_id: Some(native.into()),
                path: None,
                name: name.map(|n| n.to_string()),
                cwd: Some("/tmp".into()),
                model: None,
                thinking_level: None,
                context_used: None,
                context_max: None,
            }),
            event,
        };
        let link = |seq: i64, agent_name: &str, id: &str, atype: &str| {
            frame(
                seq,
                "native-parent",
                None,
                json!({"kind": "session.link", "agent": {"name": agent_name, "id": id, "type": atype}}),
            )
        };

        // parent announces first: child row does not exist yet -> parked, applied on upsert
        ingest_event(&st, "inst_a", 1, "rt_a", &link(10, "Explore#aaaa1111", "aaaa1111-2222", "Explore"))
            .await
            .unwrap();
        let parked: i64 =
            sqlx::query_scalar("SELECT COUNT(*) FROM pending_links WHERE child_name = 'Explore#aaaa1111'")
                .fetch_one(&st.pool)
                .await
                .unwrap();
        assert_eq!(parked, 1, "link waits for the child to introduce itself");
        ingest_event(
            &st,
            "inst_a",
            1,
            "rt_a",
            &frame(11, "native-child-a", Some("Explore#aaaa1111"), json!({"kind": "agent.state", "busy": true})),
        )
        .await
        .unwrap();

        // child announces first: link applies immediately
        ingest_event(
            &st,
            "inst_a",
            1,
            "rt_a",
            &frame(12, "native-child-b", Some("Explore#bbbb2222"), json!({"kind": "agent.state", "busy": true})),
        )
        .await
        .unwrap();
        ingest_event(&st, "inst_a", 1, "rt_a", &link(13, "Explore#bbbb2222", "bbbb2222-3333", "Explore"))
            .await
            .unwrap();

        let linked: Vec<(String, Option<String>, Option<String>)> = sqlx::query_as(
            "SELECT s.name, s.parent_session_id, s.agent_type FROM sessions s
              WHERE s.name IN ('Explore#aaaa1111','Explore#bbbb2222')",
        )
        .fetch_all(&st.pool)
        .await
        .unwrap();
        assert_eq!(linked.len(), 2, "both children exist");
        for (name, parent, atype) in &linked {
            assert!(parent.is_some(), "{name} must carry its parent link");
            assert_eq!(atype.as_deref(), Some("Explore"));
            assert_eq!(
                parent.as_deref(),
                Some(
                    sqlx::query_scalar::<_, String>("SELECT id FROM sessions WHERE native_id = 'native-parent'")
                        .fetch_one(&st.pool)
                        .await
                        .unwrap()
                        .as_str()
                ),
                "link points at the parent session"
            );
        }
        let left: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM pending_links").fetch_one(&st.pool).await.unwrap();
        assert_eq!(left, 0, "resolved links leave the parking lot");
    }

    #[tokio::test]
    async fn agent_queue_snapshots_coalesce_to_one_row() {
        let st = state().await;
        for (seq, event) in [
            (
                20i64,
                json!({"kind": "agent.queue", "class": "intermediate", "digest": "a", "steering": [], "follow_up": ["one"]}),
            ),
            (
                21,
                json!({"kind": "agent.queue", "class": "intermediate", "digest": "b", "steering": ["steer"], "follow_up": ["one", "two"]}),
            ),
            (
                22,
                json!({"kind": "agent.queue", "class": "intermediate", "digest": null, "steering": [], "follow_up": []}),
            ),
        ] {
            ingest_event(&st, "inst_a", 1, "rt_a", &ev("rt_a", seq, event))
                .await
                .unwrap();
        }
        let (rows, last_payload): (i64, String) = sqlx::query_as(
            "SELECT COUNT(*), MAX(payload) FROM session_events WHERE kind = 'agent.queue'",
        )
        .fetch_one(&st.pool)
        .await
        .unwrap();
        assert_eq!(rows, 1, "queue is latest-wins state, not history");
        assert!(last_payload.contains("\"digest\":null"), "final stamp applied: {last_payload}");
    }

    #[tokio::test]
    async fn tool_updates_coalesce_to_one_row_per_call() {
        let st = state().await;
        ingest_event(
            &st,
            "inst_a",
            1,
            "rt_a",
            &ev(
                "rt_a",
                5,
                json!({"kind":"tool.start","class":"canonical","tool_call_id":"tc_a","name":"Agent","args":"{}"}),
            ),
        )
        .await
        .unwrap();
        for seq in 6..9 {
            ingest_event(
                &st,
                "inst_a",
                1,
                "rt_a",
                &ev(
                    "rt_a",
                    seq,
                    json!({"kind":"tool.update","class":"intermediate","tool_call_id":"tc_a","name":"Agent","text":"tick"}),
                ),
            )
            .await
            .unwrap();
        }
        let (rows, last_seq): (i64, i64) = sqlx::query_as(
            "SELECT COUNT(*), MAX(sequence) FROM session_events WHERE kind = 'tool.update' AND tool_call_id = 'tc_a'",
        )
        .fetch_one(&st.pool)
        .await
        .unwrap();
        assert_eq!(rows, 1, "progress ticks must not accumulate rows");
        assert_eq!(last_seq, 8, "row carries the latest tick");
        // a different tool call keeps its own row
        ingest_event(
            &st,
            "inst_a",
            1,
            "rt_a",
            &ev(
                "rt_a",
                9,
                json!({"kind":"tool.update","class":"intermediate","tool_call_id":"tc_b","name":"Agent","text":"other"}),
            ),
        )
        .await
        .unwrap();
        let rows: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM session_events WHERE kind = 'tool.update'")
            .fetch_one(&st.pool)
            .await
            .unwrap();
        assert_eq!(rows, 2);
    }

    #[tokio::test]
    async fn flat_snapshot_replaces_transcript_and_acks_live_cursor() {
        let st = state().await;
        // Live streamed event (flat payload per contract).
        ingest_event(
            &st,
            "inst_a",
            1,
            "rt_a",
            &ev("rt_a", 1, json!({"kind":"message.end","class":"canonical","message_id":"m1","role":"user","text":"live only"})),
        )
        .await
        .unwrap();
        // Snapshot in the SAME wire shape: messages flat on `event`. The old
        // nested-payload-only read applied an empty snapshot and erased this.
        let ack = ingest_event(
            &st,
            "inst_a",
            1,
            "rt_a",
            &ev(
                "rt_a",
                2,
                json!({"kind":"history.snapshot","class":"canonical","messages":[
                    {"role":"user","text":"full one"},
                    {"role":"assistant","text":"full two"}]}),
            ),
        )
        .await
        .unwrap();
        assert_eq!(ack, 2, "ack is the live cursor, never the reserved band seq");
        assert_eq!(
            canonical_texts(&st).await,
            vec!["full one", "full two"],
            "transcript is replaced by the snapshot, not erased"
        );
        let cur: i64 = sqlx::query_scalar("SELECT last_seq FROM runtimes WHERE runtime_id = 'rt_a'")
            .fetch_one(&st.pool)
            .await
            .unwrap();
        assert_eq!(cur, 2);
    }

    #[tokio::test]
    async fn empty_snapshot_cannot_erase_transcript() {
        let st = state().await;
        ingest_event(
            &st,
            "inst_a",
            1,
            "rt_a",
            &ev("rt_a", 1, json!({"kind":"message.end","class":"canonical","message_id":"m1","role":"user","text":"keep me"})),
        )
        .await
        .unwrap();
        let ack = ingest_event(
            &st,
            "inst_a",
            1,
            "rt_a",
            &ev("rt_a", 2, json!({"kind":"history.snapshot","class":"canonical","messages":[]})),
        )
        .await
        .unwrap();
        assert_eq!(ack, 1, "empty claim is refused; cursor held");
        assert_eq!(canonical_texts(&st).await, vec!["keep me"]);
    }
}

#[cfg(test)]
mod archive_tests {
    use super::*;

    async fn pool() -> SqlitePool {
        let dir = std::env::temp_dir().join(format!("pihub-arch-{}", crate::db::new_id("")));
        std::fs::create_dir_all(&dir).unwrap();
        let cfg = crate::config::Config {
            database_url: format!("sqlite://{}/t.db?mode=rwc", dir.display()),
            max_conn: 1,
            ..Default::default()
        };
        crate::AppState::build(cfg).await.unwrap().pool
    }

    #[tokio::test]
    async fn idle_sessions_hide_and_busy_or_fresh_ones_stay() {
        let pool = pool().await;
        sqlx::query("INSERT INTO users (id, username, email, password_hash, role) VALUES (1,'u','u@x','x','admin')")
            .execute(&pool).await.unwrap();
        sqlx::query("INSERT INTO installations (id, user_id) VALUES ('inst_a', 1)")
            .execute(&pool).await.unwrap();
        for id in ["ss_old", "ss_new", "ss_busy"] {
            sqlx::query("INSERT INTO sessions (id, installation_id, owner_user_id, native_id) VALUES (?1,'inst_a',1,?1)")
                .bind(id).execute(&pool).await.unwrap();
        }
        let old = crate::db::ts_minus_secs(40 * 86_400);
        sqlx::query("UPDATE sessions SET updated_at = ?1 WHERE id IN ('ss_old','ss_busy')")
            .bind(&old).execute(&pool).await.unwrap();
        sqlx::query("UPDATE sessions SET busy = 1 WHERE id = 'ss_busy'")
            .execute(&pool).await.unwrap();

        auto_archive(&pool, 30).await;

        let archived = |id: &'static str| {
            let p = pool.clone();
            async move {
                sqlx::query_scalar::<_, i64>("SELECT archived FROM sessions WHERE id=?1")
                    .bind(id).fetch_one(&p).await.unwrap()
            }
        };
        assert_eq!(archived("ss_old").await, 1);
        assert_eq!(archived("ss_new").await, 0);
        assert_eq!(archived("ss_busy").await, 0);
    }
}

/// v3: adopt a resume predecessor named by its session file (pi reports it at
/// session_start). Runs at HELLO, before any events flow, so the superseded
/// row leaves the live list the moment the resumed session appears - the
/// entry-id detector in chain.rs remains the safety net for bundles that
/// never learned to report the path. Idempotent and conservative: never
/// overwrites an existing link, never adopts an unknown path.
pub async fn adopt_predecessor(
    pool: &SqlitePool,
    installation_id: &str,
    child_session_id: &str,
    previous_path: &str,
) -> Option<String> {
    let parent: Option<String> = sqlx::query_scalar(
        "SELECT id FROM sessions
          WHERE installation_id = ?1 AND id <> ?2 AND native_path = ?3
          ORDER BY updated_at DESC LIMIT 1",
    )
    .bind(installation_id)
    .bind(child_session_id)
    .bind(previous_path)
    .fetch_optional(pool)
    .await
    .ok()?;
    let pid = parent?;
    let _ = sqlx::query("UPDATE sessions SET archived = 1, updated_at = ?2 WHERE id = ?1")
        .bind(&pid)
        .bind(crate::db::now_ts())
        .execute(pool)
        .await;
    let _ = sqlx::query("UPDATE sessions SET continued_from = ?2 WHERE id = ?1 AND continued_from IS NULL")
        .bind(child_session_id)
        .bind(&pid)
        .execute(pool)
        .await;
    tracing::info!(child = child_session_id, continued_from = %pid, "resume adopted predecessor at hello");
    Some(pid)
}
