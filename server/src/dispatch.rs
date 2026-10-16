use sqlx::SqlitePool;

use crate::agents::RtKey;
use crate::db::now_ts;
use crate::model::{CommandExecute, CommandTarget, FanMsg};
use crate::state::AppState;

/// Statuses that release the runtime's single in-flight slot.
pub fn is_terminal(status: &str) -> bool {
    matches!(status, "completed" | "failed" | "cancelled" | "unknown")
}

/// Highest queue position + 1 for this session (plain FIFO ordering).
pub async fn next_position(pool: &SqlitePool, session_id: &str) -> Result<i64, sqlx::Error> {
    let v: i64 = sqlx::query_scalar(
        "SELECT COALESCE(MAX(position), 0) + 1 FROM commands WHERE session_id = ?1",
    )
    .bind(session_id)
    .fetch_one(pool)
    .await?;
    Ok(v)
}

/// Reorder a pending command within the pending list of its session.
pub async fn move_pending(pool: &SqlitePool, id: &str, position: i64) -> Result<(), sqlx::Error> {
    let mut tx = pool.begin().await?;
    let (session_id, cur): (String, i64) =
        sqlx::query_as("SELECT session_id, position FROM commands WHERE id = ?1")
            .bind(id)
            .fetch_one(&mut *tx)
            .await?;
    if position < cur {
        sqlx::query(
            "UPDATE commands SET position = position + 1
              WHERE session_id = ?1 AND status = 'pending' AND position >= ?2 AND position < ?3",
        )
        .bind(&session_id)
        .bind(position)
        .bind(cur)
        .execute(&mut *tx)
        .await?;
    } else if position > cur {
        sqlx::query(
            "UPDATE commands SET position = position - 1
              WHERE session_id = ?1 AND status = 'pending' AND position > ?2 AND position <= ?3",
        )
        .bind(&session_id)
        .bind(cur)
        .bind(position)
        .execute(&mut *tx)
        .await?;
    }
    sqlx::query("UPDATE commands SET position = ?2 WHERE id = ?1")
        .bind(id)
        .bind(position.max(0))
        .execute(&mut *tx)
        .await?;
    tx.commit().await
}

pub async fn set_runtime_tag(pool: &SqlitePool, command_id: &str, runtime_id: &str) -> Result<(), sqlx::Error> {
    sqlx::query(
        "UPDATE commands SET payload = json_set(payload, '$._rt', ?2) WHERE id = ?1",
    )
    .bind(command_id)
    .bind(runtime_id)
    .execute(pool)
    .await?;
    Ok(())
}

/// Commands occupying a runtime is no longer a dispatch gate: prompts are
/// injected as soon as the runtime is connected (pi queues follow-ups itself
/// and shows them in its own UI). A hub-side single-slot gate deadlocked
/// whenever a completion proof was lost (e.g. auto-compaction swallowing the
/// tagged message.end) — every later prompt waited forever behind it.

/// A consumed user message closes the prompt command that carried the same
/// text. Chain mode never tags message.end with a command_id, so text
/// equality is the reliable "pi took it" proof — and it works against old
/// extensions too. Called from chain apply and from the live ingest path.
pub async fn complete_prompt_by_text(st: &AppState, session_id: &str, text: &str) {
    let text = text.trim();
    if text.is_empty() {
        return;
    }
    let ids: Vec<String> = sqlx::query_scalar(
        "SELECT id FROM commands WHERE session_id = ?1 AND kind = 'prompt'
           AND status IN ('dispatched','acknowledged','executing')
           AND TRIM(json_extract(payload, '$.text')) = ?2",
    )
    .bind(session_id)
    .bind(text)
    .fetch_all(&st.pool)
    .await
    .unwrap_or_default();
    for id in ids {
        let affected = sqlx::query(
            "UPDATE commands SET status = 'completed', completed_at = ?2 \
             WHERE id = ?1 AND status IN ('dispatched','acknowledged','executing')",
        )
        .bind(&id)
        .bind(now_ts())
        .execute(&st.pool)
        .await
        .unwrap_or_default()
        .rows_affected();
        if affected > 0 {
            st.agents
                .in_flight
                .lock()
                .unwrap_or_else(|p| p.into_inner())
                .remove(&id);
            tracing::info!(command_id = %id, "prompt completed by consumed message");
            publish_command(st, &id).await;
        }
    }
}

pub fn send_to_runtime(st: &AppState, installation_id: &str, runtime_id: &str, msg: &serde_json::Value) -> bool {
    let ok = match st.agents.get(&RtKey {
        installation_id: installation_id.to_string(),
        runtime_id: runtime_id.to_string(),
    }) {
        Some(h) => h.sender.send(msg.clone()).is_ok(),
        None => false,
    };
    ok
}

#[derive(sqlx::FromRow)]
struct Cand {
    id: String,
    kind: String,
    payload: String,
    installation_id: String,
    target_native_session_id: String,
    active_runtime_id: Option<String>,
    archived: i64,
}

/// Dispatch the next eligible queued command of `session_id`, if allowed.
/// `interrupt` is considered first (out-of-band), the rest strictly by FIFO position.
pub async fn dispatch_session(st: &AppState, session_id: &str) {
    let pool = &st.pool;
    let cands: Vec<Cand> = match sqlx::query_as(
        "SELECT c.id, c.kind, c.payload, c.installation_id, c.target_native_session_id,
                s.active_runtime_id, s.archived
           FROM commands c JOIN sessions s ON s.id = c.session_id
          WHERE c.session_id = ?1 AND c.status = 'pending'
          ORDER BY CASE WHEN c.kind = 'interrupt' THEN 0 ELSE 1 END, c.position, c.id",
    )
    .bind(session_id)
    .fetch_all(pool)
    .await
    {
        Ok(v) => v,
        Err(e) => {
            tracing::warn!(error = %e, "dispatch query failed");
            return;
        }
    };

    for c in cands {
        if c.archived != 0 {
            return;
        }
        // Dispatch only while the target session is active on a runtime.
        let runtime_id = match &c.active_runtime_id {
            Some(r) => r.clone(),
            None => return,
        };
        let handle = match st.agents.get(&RtKey {
            installation_id: c.installation_id.clone(),
            runtime_id: runtime_id.clone(),
        }) {
            Some(h) => h,
            // Runtime offline: the command stays queued until it returns.
            None => {
                return;
            }
        };
        if let Some(req) = crate::model::required_capability(&c.kind) {
            if !handle.capabilities.iter().any(|x| x == req) {
                tracing::debug!(command_id = %c.id, kind = %c.kind, "capability not advertised");
                continue;
            }
        }

        let mut payload: serde_json::Value =
            serde_json::from_str(&c.payload).unwrap_or(serde_json::Value::Object(Default::default()));
        if let Some(obj) = payload.as_object_mut() {
            obj.remove("_rt"); // internal bookkeeping never reaches the agent
        }
        let frame = serde_json::to_value(CommandExecute {
            v: 1,
            kind: "command.execute",
            command_id: c.id.clone(),
            target: CommandTarget {
                installation_id: c.installation_id.clone(),
                native_session_id: c.target_native_session_id.clone(),
                runtime_id: runtime_id.clone(),
            },
            command: c.kind.clone(),
            payload,
        })
        .unwrap_or(serde_json::Value::Null);

        if handle.sender.send(frame).is_err() {
            // Connection vanished: keep the command queued for the next trigger.
            tracing::debug!(command_id = %c.id, "agent connection gone");
            return;
        }
        let r = sqlx::query(
            "UPDATE commands SET status = 'dispatched', dispatched_at = ?1,
                    payload = json_set(payload, '$._rt', ?3)
              WHERE id = ?2 AND status = 'pending'",
        )
        .bind(now_ts())
        .bind(&c.id)
        .bind(&runtime_id)
        .execute(pool)
        .await;
        match r {
            Ok(res) if res.rows_affected() == 1 => {
                // `_rt` records the owning runtime for disconnect bookkeeping.
                let _ = set_runtime_tag(pool, &c.id, &runtime_id).await;
                st.agents
                    .in_flight
                    .lock()
                    .unwrap_or_else(|p| p.into_inner())
                    .insert(c.id.clone(), runtime_id.clone());
                tracing::info!(command_id = %c.id, kind = %c.kind, runtime_id, "command dispatched");
                publish_command(st, &c.id).await;
                // No in-flight slot: the loop keeps dispatching the rest of
                // the queue; pi's own follow-up queue keeps their order.
            }
            Ok(_) => return,
            Err(e) => {
                tracing::warn!(error = %e, "dispatch update failed");
                return;
            }
        }
    }
}

/// Fan out `command.update` (plus a refreshed session summary for pending counts).
pub async fn publish_command(st: &AppState, command_id: &str) {
    let cmd = match crate::http::command_out(st, command_id).await {
        Ok(c) => c,
        Err(_) => return,
    };
    let owner = sqlx::query_scalar::<_, i64>("SELECT owner_user_id FROM commands WHERE id = ?1")
        .bind(command_id)
        .fetch_optional(&st.pool)
        .await
        .unwrap_or(None);
    let session = crate::http::session_summary(st, &cmd.session_id).await.ok();
    st.fanout.publish(FanMsg::Command {
        owner,
        command: std::sync::Arc::new(cmd.clone()),
        session: session.clone(),
    });
    if let Some(session) = session {
        st.fanout.publish(FanMsg::Session { owner, session });
    }
}

/// Real extensions mark remote-prompt completion by tagging the final
/// `message.end` with `command_id` (spec §8/§10: the durable transcript record
/// is the proof). Treat that tag as `completed` unless the command already
/// reached a terminal state via an explicit `command.status`.
pub async fn complete_by_tag(st: &AppState, command_id: &str) {
    let affected = sqlx::query(
        "UPDATE commands SET status = 'completed', completed_at = ?2 \
         WHERE id = ?1 AND status IN ('dispatched','acknowledged','executing')",
    )
    .bind(command_id)
    .bind(now_ts())
    .execute(&st.pool)
    .await
    .unwrap_or_default()
    .rows_affected();
    if affected == 0 {
        return;
    }
    publish_command(st, command_id).await;
    if let Ok(Some(session_id)) = sqlx::query_scalar::<_, String>(
        "SELECT session_id FROM commands WHERE id = ?1",
    )
    .bind(command_id)
    .fetch_optional(&st.pool)
    .await
    {
        dispatch_session(st, &session_id).await;
    }
}

/// pi reported the delivery mode of a queued prompt (follow-up vs steer):
/// stamp it onto the command so the web echo says "Follow-up queued" /
/// "Steering pi" instead of a generic "sending".
pub async fn stamp_command_mode(st: &AppState, command_id: &str, mode: &str) {
    let affected = sqlx::query(
        "UPDATE commands SET payload = json_set(payload, '$._mode', ?2)
         WHERE id = ?1 AND status IN ('dispatched','acknowledged','executing')",
    )
    .bind(command_id)
    .bind(mode)
    .execute(&st.pool)
    .await
    .unwrap_or_default()
    .rows_affected();
    if affected > 0 {
        publish_command(st, command_id).await;
    }
}

/// Same, joined by prompt text (user.queued events from pi's own input path
/// carry no command_id; the hub-issued one whose text matches is theirs).
pub async fn stamp_command_mode_by_text(st: &AppState, session_id: &str, text: &str, mode: &str) {
    let text = text.trim();
    if text.is_empty() {
        return;
    }
    let ids: Vec<String> = sqlx::query_scalar(
        "SELECT id FROM commands WHERE session_id = ?1 AND kind = 'prompt'
           AND status IN ('dispatched','acknowledged','executing')
           AND json_extract(payload, '$._mode') IS NULL
           AND TRIM(json_extract(payload, '$.text')) = ?2",
    )
    .bind(session_id)
    .bind(text)
    .fetch_all(&st.pool)
    .await
    .unwrap_or_default();
    for id in ids {
        stamp_command_mode(st, &id, mode).await;
    }
}

/// Dispatch every session that has pending commands (15s safety tick).
pub async fn dispatch_all(st: &AppState) {
    let ids: Vec<String> = match sqlx::query_scalar(
        "SELECT DISTINCT session_id FROM commands WHERE status = 'pending' LIMIT 200",
    )
    .fetch_all(&st.pool)
    .await
    {
        Ok(v) => v,
        Err(e) => {
            tracing::warn!(error = %e, "dispatch tick query failed");
            return;
        }
    };
    for id in ids {
        dispatch_session(st, &id).await;
    }
}

/// Queue-trigger consumer. Dispatch requests arrive as session ids, are
/// coalesced, and processed sequentially by this single task (keeps writes
/// serialized, which also behaves well with pool_max_size = 1).
pub async fn run_consumer(st: AppState, mut rx: tokio::sync::mpsc::UnboundedReceiver<String>) {
    loop {
        // Block until a trigger arrives (no polling), then coalesce everything
        // already queued and dispatch each session once.
        let Some(first) = rx.recv().await else { return };
        let mut pending: std::collections::HashSet<String> = std::collections::HashSet::new();
        pending.insert(first);
        while let Ok(id) = rx.try_recv() {
            pending.insert(id);
        }
        for id in pending {
            dispatch_session(&st, &id).await;
        }
    }
}

/// On disconnect: an in-flight command with no status ever received goes back to
/// `pending`; one that reported any status becomes `unknown` (never re-run).
pub async fn handle_runtime_disconnect(st: &AppState, runtime_id: &str) {
    let cmds: Vec<(String, String)> = st
        .agents
        .in_flight
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .iter()
        .map(|(k, v)| (k.clone(), v.clone()))
        .collect();
    let seen: std::collections::HashSet<String> = st
        .agents
        .status_seen
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .clone();
    for (cid, rt) in cmds {
        if rt != runtime_id {
            continue;
        }
        let status = if seen.contains(&cid) { "unknown" } else { "pending" };
        let _ = sqlx::query(
            "UPDATE commands SET status = ?2, dispatched_at = NULL WHERE id = ?1 AND status IN ('dispatched','acknowledged','executing')",
        )
        .bind(&cid)
        .bind(status)
        .execute(&st.pool)
        .await;
        tracing::info!(command_id = %cid, runtime_id, new_status = status, "command on runtime disconnect");
        publish_command(st, &cid).await;
    }
    st.agents
        .in_flight
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .retain(|_cid, rt| rt != runtime_id);
}

/// Insert a queued command (used by the HTTP layer and by integration tests).
#[allow(clippy::too_many_arguments)]
pub async fn insert_command(
    pool: &SqlitePool,
    session_id: &str,
    owner_user_id: i64,
    installation_id: &str,
    native_session_id: &str,
    kind: &str,
    payload: &str,
    idempotency_key: Option<&str>,
) -> Result<String, sqlx::Error> {
    let cid = crate::db::new_id("cmd_");
    let pos = next_position(pool, session_id).await?;
    sqlx::query(
        "INSERT INTO commands (id, session_id, owner_user_id, installation_id,
                               target_native_session_id, kind, payload, status, position, idempotency_key)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, 'pending', ?8, ?9)",
    )
    .bind(&cid)
    .bind(session_id)
    .bind(owner_user_id)
    .bind(installation_id)
    .bind(native_session_id)
    .bind(kind)
    .bind(payload)
    .bind(pos)
    .bind(idempotency_key)
    .execute(pool)
    .await?;
    Ok(cid)
}

#[cfg(test)]
mod tests {
    use super::*;

    async fn state() -> (AppState, String, String) {
        let dir = std::env::temp_dir().join(format!("pihub-q-{}", crate::db::new_id("")));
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
        sqlx::query(
            "INSERT INTO sessions (id, installation_id, owner_user_id, native_id)
             VALUES ('ss_a', 'inst_a', 1, 'native-a')",
        )
        .execute(&st.pool)
        .await
        .unwrap();
        (st, "ss_a".to_string(), "inst_a".to_string())
    }

    async fn positions(st: &AppState, session: &str) -> Vec<(String, i64)> {
        sqlx::query_as("SELECT id, position FROM commands WHERE session_id = ?1 ORDER BY position, id")
            .bind(session)
            .fetch_all(&st.pool)
            .await
            .unwrap()
    }

    #[tokio::test]
    async fn fifo_order_is_append_only() {
        let (st, ss, inst) = state().await;
        let a = insert_command(&st.pool, &ss, 1, &inst, "native-a", "prompt", r#"{"text":"one"}"#, None)
            .await
            .unwrap();
        let b = insert_command(&st.pool, &ss, 1, &inst, "native-a", "prompt", r#"{"text":"two"}"#, None)
            .await
            .unwrap();
        let c = insert_command(&st.pool, &ss, 1, &inst, "native-a", "prompt", r#"{"text":"three"}"#, None)
            .await
            .unwrap();
        let pos = positions(&st, &ss).await;
        assert_eq!(
            pos.iter().map(|(id, p)| (id.as_str(), *p)).collect::<Vec<_>>(),
            vec![(a.as_str(), 1), (b.as_str(), 2), (c.as_str(), 3)]
        );
    }

    #[tokio::test]
    async fn move_reorders_pending() {
        let (st, ss, inst) = state().await;
        let a = insert_command(&st.pool, &ss, 1, &inst, "native-a", "prompt", "{}", None)
            .await
            .unwrap();
        let _b = insert_command(&st.pool, &ss, 1, &inst, "native-a", "prompt", "{}", None)
            .await
            .unwrap();
        let c = insert_command(&st.pool, &ss, 1, &inst, "native-a", "prompt", "{}", None)
            .await
            .unwrap();
        move_pending(&st.pool, &c, 0).await.unwrap();
        let ids: Vec<String> = positions(&st, &ss).await.into_iter().map(|(i, _)| i).collect();
        assert_eq!(ids, vec![c.clone(), a.clone(), _b.clone()]);
        move_pending(&st.pool, &c, 5).await.unwrap();
        let ids: Vec<String> = positions(&st, &ss).await.into_iter().map(|(i, _)| i).collect();
        assert_eq!(ids, vec![a, _b, c]);
    }

    #[tokio::test]
    async fn cancel_only_affects_pending() {
        let (st, ss, inst) = state().await;
        let a = insert_command(&st.pool, &ss, 1, &inst, "native-a", "prompt", "{}", None)
            .await
            .unwrap();
        let b = insert_command(&st.pool, &ss, 1, &inst, "native-a", "prompt", "{}", None)
            .await
            .unwrap();
        sqlx::query("UPDATE commands SET status = 'cancelled', completed_at = ?2 WHERE id = ?1")
            .bind(&a)
            .bind(now_ts())
            .execute(&st.pool)
            .await
            .unwrap();
        let pending: Vec<String> = sqlx::query_scalar(
            "SELECT id FROM commands WHERE session_id = ?1 AND status = 'pending' ORDER BY position",
        )
        .bind(&ss)
        .fetch_all(&st.pool)
        .await
        .unwrap();
        assert_eq!(pending, vec![b]);
    }

    #[tokio::test]
    async fn idempotency_key_is_unique_per_session() {
        let (st, ss, inst) = state().await;
        let a = insert_command(
            &st.pool, &ss, 1, &inst, "native-a", "prompt", "{}", Some("k1"),
        )
        .await
        .unwrap();
        let dup = insert_command(&st.pool, &ss, 1, &inst, "native-a", "prompt", "{}", Some("k1")).await;
        assert!(matches!(
            dup,
            Err(sqlx::Error::Database(d)) if d.is_unique_violation()
        ));
        // Same key on a different session is a different command.
        sqlx::query(
            "INSERT INTO sessions (id, installation_id, owner_user_id, native_id)
             VALUES ('ss_b', 'inst_a', 1, 'native-b')",
        )
        .execute(&st.pool)
        .await
        .unwrap();
        let b = insert_command(&st.pool, "ss_b", 1, &inst, "native-b", "prompt", "{}", Some("k1"))
            .await
            .unwrap();
        assert_ne!(a, b);
    }

    #[tokio::test]
    async fn dispatch_waits_for_active_runtime_and_flushes_the_queue() {
        let (st, ss, inst) = state().await;
        let a = insert_command(&st.pool, &ss, 1, &inst, "native-a", "prompt", "{}", None)
            .await
            .unwrap();
        // No active runtime: dispatch must not move the command.
        dispatch_session(&st, &ss).await;
        let status: String = sqlx::query_scalar("SELECT status FROM commands WHERE id = ?1")
            .bind(&a)
            .fetch_one(&st.pool)
            .await
            .unwrap();
        assert_eq!(status, "pending");

        // Attach a runtime + register a live connection, then dispatch.
        sqlx::query("INSERT INTO runtimes (runtime_id, installation_id) VALUES ('rt_1', 'inst_a')")
            .execute(&st.pool)
            .await
            .unwrap();
        sqlx::query("UPDATE sessions SET active_runtime_id = 'rt_1' WHERE id = 'ss_a'")
            .execute(&st.pool)
            .await
            .unwrap();
        let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel::<serde_json::Value>();
        st.agents.attach(
            RtKey {
                installation_id: inst.clone(),
                runtime_id: "rt_1".to_string(),
            },
            crate::agents::Handle {
                epoch: 1,
                sender: tx.clone(),
                capabilities: vec!["prompt".into()],
                user_id: 1,
            },
        );
        dispatch_session(&st, &ss).await;
        let status: String = sqlx::query_scalar("SELECT status FROM commands WHERE id = ?1")
            .bind(&a)
            .fetch_one(&st.pool)
            .await
            .unwrap();
        assert_eq!(status, "dispatched");
        // No hub-side queue: everything already pending went out immediately,
        // and a prompt added afterwards dispatches on the next trigger too.
        let b = insert_command(&st.pool, &ss, 1, &inst, "native-a", "prompt", "{}", None)
            .await
            .unwrap();
        dispatch_session(&st, &ss).await;
        let status: String = sqlx::query_scalar("SELECT status FROM commands WHERE id = ?1")
            .bind(&b)
            .fetch_one(&st.pool)
            .await
            .unwrap();
        assert_eq!(status, "dispatched");
        assert_eq!(st.agents.in_flight.lock().unwrap().len(), 2);
        let frame = rx.recv().await.expect("dispatched frame");
        assert_eq!(frame["command_id"], a);
        assert_eq!(frame["command"], "prompt");
        assert!(frame["payload"].get("_rt").is_none(), "internals stay server-side");
        let frame2 = rx.recv().await.expect("second dispatched frame");
        assert_eq!(frame2["command_id"], b);
    }

    #[tokio::test]
    async fn consumed_user_message_completes_its_prompt_command() {
        let (st, ss, inst) = state().await;
        let a = insert_command(
            &st.pool, &ss, 1, &inst, "native-a", "prompt", r#"{"text":"  hello world "}"#,
            None,
        )
        .await
        .unwrap();
        sqlx::query("UPDATE commands SET status = 'executing' WHERE id = ?1")
            .bind(&a)
            .execute(&st.pool)
            .await
            .unwrap();
        // Different text: must not complete.
        complete_prompt_by_text(&st, &ss, "hello werld").await;
        let status: String = sqlx::query_scalar("SELECT status FROM commands WHERE id = ?1")
            .bind(&a)
            .fetch_one(&st.pool)
            .await
            .unwrap();
        assert_eq!(status, "executing");
        // Same text (trimmed): consumed -> completed.
        complete_prompt_by_text(&st, &ss, "hello world\n").await;
        let status: String = sqlx::query_scalar("SELECT status FROM commands WHERE id = ?1")
            .bind(&a)
            .fetch_one(&st.pool)
            .await
            .unwrap();
        assert_eq!(status, "completed");
    }
}
