//! Gauges: stamped latest-state signals (busy, queue digest). v3's rule set
//! in one place: stamps are integers or the payload is rejected; ties go to
//! the newest arrival; presence class dies at boot and at detach; legacy
//! session columns are a projection, never an independent truth.

use serde_json::{Value, json};
use sqlx::SqlitePool;

/// The keys the server understands. Unknown keys are dropped: a gauge we do
/// not project is a gauge nobody can read, and storing unreadable state is
/// how shadow truths get born.
pub fn known_key(key: &str) -> bool {
    key == "busy" || key == "queue"
}

/// Apply a gauge update. Returns true when it became the stored value.
/// `stamp` arriving non-numeric is REJECTED, not defaulted: the bug50 wedge
/// began with exactly that input. Absent stamps may be defaulted by the
/// caller (live receive time), which is distinct from garbage.
pub async fn set_gauge(
    pool: &SqlitePool,
    session_id: &str,
    key: &str,
    stamp: Option<&Value>,
    payload: &Value,
    runtime_id: Option<&str>,
) -> bool {
    let stamp = match stamp.map(|v| v.as_i64()) {
        Some(Some(s)) => s,
        Some(None) => {
            tracing::warn!(session_id, key, "gauge rejected: stamp must be an integer");
            return false;
        }
        None => crate::db::now_ms(),
    };
    if !known_key(key) {
        tracing::debug!(session_id, key, "unknown gauge key dropped");
        return false;
    }
    let class = if key == "busy" { "presence" } else { "state" };
    let value = payload.to_string();
    let r = sqlx::query(
        "INSERT INTO gauges(session_id, key, class, stamp, value, runtime_id)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6)
         ON CONFLICT(session_id, key) DO UPDATE
           SET stamp = excluded.stamp, value = excluded.value, runtime_id = excluded.runtime_id,
               updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')
         WHERE excluded.stamp >= gauges.stamp",
    )
    .bind(session_id)
    .bind(key)
    .bind(class)
    .bind(stamp)
    .bind(&value)
    .bind(runtime_id)
    .execute(pool)
    .await;
    let applied = r.map(|r| r.rows_affected() > 0).unwrap_or(false);
    if applied {
        project(pool, session_id, key, stamp, payload).await;
    }
    applied
}

/// Legacy projection. Readers still look at sessions.* this release; the
/// gauge table is the truth they will read next release.
async fn project(pool: &SqlitePool, session_id: &str, key: &str, stamp: i64, payload: &Value) {
    match key {
        "busy" => {
            let busy = payload.get("busy").and_then(Value::as_bool).unwrap_or(false) as i64;
            let _ = sqlx::query("UPDATE sessions SET busy = ?1, busy_stamp = ?2 WHERE id = ?3")
                .bind(busy)
                .bind(stamp)
                .bind(session_id)
                .execute(pool)
                .await;
        }
        "queue" => {
            let _ = sqlx::query("UPDATE sessions SET queue_json = ?1, queue_stamp = ?2 WHERE id = ?3")
                .bind(payload.to_string())
                .bind(stamp)
                .bind(session_id)
                .execute(pool)
                .await;
        }
        _ => {}
    }
}

/// Presence dies with its connection (and with the process at boot): a
/// gauge nobody is publishing is not state, it is a ghost. Clearing the
/// stamp floor means the next connection's first stamp always applies.
pub async fn clear_presence(pool: &SqlitePool, session_id: &str) {
    let _ = sqlx::query("DELETE FROM gauges WHERE session_id = ?1 AND class = 'presence'")
        .bind(session_id)
        .execute(pool)
        .await;
    let _ = sqlx::query("UPDATE sessions SET busy = 0, busy_stamp = NULL WHERE id = ?1")
        .bind(session_id)
        .execute(pool)
        .await;
}

/// The replay object cold readers get; also the shape future
/// `GET /sessions/{id}/gauges` will serve.
pub async fn snapshot(pool: &SqlitePool, session_id: &str) -> Vec<Value> {
    let rows: Vec<(String, i64, String)> = sqlx::query_as(
        "SELECT key, stamp, value FROM gauges WHERE session_id = ?1",
    )
    .bind(session_id)
    .fetch_all(pool)
    .await
    .unwrap_or_default();
    rows.into_iter()
        .filter_map(|(key, stamp, value)| {
            serde_json::from_str::<Value>(&value)
                .ok()
                .map(|payload| json!({"key": key, "stamp": stamp, "payload": payload}))
        })
        .collect()
}

/// Presence published by `runtime_id` for every session except `keep_native`
/// (the runtime's now-active session). pi's /resume and /new abandon a session
/// mid-generation; the abandoned row's busy gauge must not live on as a
/// "generating" ghost. Returns the retired (session_id, native_id) pairs so
/// the caller can broadcast.
pub async fn retire_runtime_presence(
    pool: &SqlitePool,
    installation_id: &str,
    runtime_id: &str,
    keep_native: Option<&str>,
) -> Vec<(String, String)> {
    let rows: Vec<(String, String)> = match sqlx::query_as(
        "SELECT DISTINCT g.session_id, s.native_id FROM gauges g
           JOIN sessions s ON s.id = g.session_id
          WHERE g.runtime_id = ?1 AND g.class = 'presence'
            AND s.installation_id = ?3
            AND s.native_id <> COALESCE(?2, '')",
    )
    .bind(runtime_id)
    .bind(keep_native)
    .bind(installation_id)
    .fetch_all(pool)
    .await
    {
        Ok(r) => r,
        Err(_) => return Vec::new(),
    };
    for (sid, _) in &rows {
        clear_presence(pool, sid).await;
    }
    rows
}
