use serde_json::{json, Value};
use sqlx::SqlitePool;

/// Append a secret-free audit row. Failures are logged, never fatal.
pub async fn record(pool: &SqlitePool, user_id: Option<i64>, installation_id: Option<&str>, kind: &str, detail: Value) {
    // Audit detail is secret-free by construction: only ids, kinds and counts are
    // ever passed in. Oversized details are replaced, never truncated mid-value.
    let detail = detail.to_string();
    let detail = if detail.len() > 2000 {
        json!({"truncated": true}).to_string()
    } else {
        detail
    };
    let r = sqlx::query(
        "INSERT INTO audit_events (user_id, installation_id, kind, detail) VALUES (?1, ?2, ?3, ?4)",
    )
    .bind(user_id)
    .bind(installation_id)
    .bind(kind)
    .bind(&detail)
    .execute(pool)
    .await;
    if let Err(e) = r {
        tracing::warn!(error = %e, kind, "audit insert failed");
    }
}
