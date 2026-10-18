use std::str::FromStr;

use sqlx::sqlite::{SqliteConnectOptions, SqlitePoolOptions};
use sqlx::SqlitePool;

use crate::error::AppError;

pub const MIGRATOR: sqlx::migrate::Migrator = sqlx::migrate!("./migrations");

/// Strip URL options sqlx does not understand (`mode=rwc`, `_journal`, ...).
fn clean_url(url: &str) -> String {
    let (base, query) = match url.split_once('?') {
        Some((b, q)) => (b, Some(q)),
        None => (url, None),
    };
    let base = base
        .strip_prefix("sqlite://")
        .map(|p| format!("sqlite:{p}"))
        .unwrap_or_else(|| base.to_string());
    match query {
        Some(q) => {
            let keep: Vec<&str> = q
                .split('&')
                .filter(|kv| {
                    let k = kv.split('=').next().unwrap_or("");
                    !matches!(
                        k,
                        "mode" | "_journal" | "_busy" | "cache" | "busy_timeout" | "journal_mode"
                    )
                })
                .collect();
            if keep.is_empty() {
                base
            } else {
                format!("{base}?{}", keep.join("&"))
            }
        }
        None => base,
    }
}

/// Path portion of a sqlite URL, if it refers to a local file.
pub fn url_path(url: &str) -> Option<String> {
    let rest = clean_url(url);
    let p = rest.strip_prefix("sqlite:")?;
    if p.is_empty() || p == ":memory:" {
        None
    } else {
        Some(p.to_string())
    }
}

/// Create the pool: WAL + busy_timeout pragmas, embedded migrations applied.
pub async fn connect(database_url: &str, max_size: u32) -> Result<SqlitePool, AppError> {
    let url = clean_url(database_url);
    if let Some(path) = url_path(database_url) {
        if let Some(parent) = std::path::Path::new(&path).parent() {
            if !parent.as_os_str().is_empty() {
                let _ = std::fs::create_dir_all(parent);
            }
        }
    }
    let opts = SqliteConnectOptions::from_str(&url)
        .map_err(|e| AppError::Config(format!("bad database url: {e}")))?
        .create_if_missing(true)
        .busy_timeout(std::time::Duration::from_millis(5000))
        .synchronous(sqlx::sqlite::SqliteSynchronous::Normal);

    let pool = SqlitePoolOptions::new()
        .max_connections(max_size)
        .acquire_timeout(std::time::Duration::from_secs(10))
        .connect_with(opts)
        .await
        .map_err(|e| AppError::Db(format!("cannot open database: {e}")))?;

    sqlx::query("PRAGMA journal_mode=WAL")
        .execute(&pool)
        .await
        .ok();
    sqlx::query("PRAGMA foreign_keys=ON")
        .execute(&pool)
        .await
        .ok();

    MIGRATOR
        .run(&pool)
        .await
        .map_err(|e| AppError::Db(format!("migration failed: {e}")))?;
    // The search index is derived data. Triggers only know rows written
    // after their creation, so backfill whatever they predate; if the FTS
    // table is ever dropped or corrupted this rebuilds it - the events
    // table is the source of truth, the index is disposable.
    sqlx::query(
        "INSERT OR REPLACE INTO events_fts(rowid, session_id, kind, created_at, body)
         SELECT se.id, se.session_id, se.kind, se.created_at,
           substr(CASE
             WHEN se.kind = 'message.end' THEN
               coalesce(json_extract(se.payload,'$.role'),'') || ' ' ||
               coalesce(json_extract(se.payload,'$.text'),'') || ' ' ||
               coalesce(json_extract(se.payload,'$.thinking'),'')
             WHEN se.kind = 'tool.start' THEN
               coalesce(json_extract(se.payload,'$.name'),'') || ' ' ||
               substr(coalesce(json_extract(se.payload,'$.args'),''), 1, 800)
             ELSE
               coalesce(json_extract(se.payload,'$.name'),'') || ' ' ||
               substr(coalesce(json_extract(se.payload,'$.output'),''), 1, 800)
           END, 1, 4000)
         FROM session_events se
         WHERE se.kind IN ('message.end','tool.start','tool.end')
           AND NOT EXISTS (SELECT 1 FROM events_fts f WHERE f.rowid = se.id)",
    )
    .execute(&pool)
    .await
    .ok();
    // busy is live presence, not history: nothing is generating before the
    // first connection, and reconnecting agents re-publish their state.
    sqlx::query("UPDATE sessions SET busy = 0")
        .execute(&pool)
        .await
        .ok();
    // busy_stamp is LWW-compared numerically; a TEXT stamp (SQLite affinity
    // let one slip in) outranks every integer and wedges the gauge forever.
    sqlx::query("UPDATE sessions SET busy_stamp = NULL WHERE typeof(busy_stamp) != 'integer'")
        .execute(&pool)
        .await
        .ok();
    Ok(pool)
}

/// Current UTC timestamp in the same format the schema defaults use.
/// Epoch milliseconds: the numeric clock for INTEGER stamp columns
/// (`sessions.busy_stamp`) - RFC3339 strings must never bind there.
pub fn now_ms() -> i64 {
    time::OffsetDateTime::now_utc().unix_timestamp_nanos() as i64 / 1_000_000
}

pub fn now_ts() -> String {
    time::OffsetDateTime::now_utc()
        .format(&time::format_description::well_known::Rfc3339)
        .unwrap_or_default()
}

/// `now - days` as a schema-format timestamp.
pub fn ts_minus_secs(secs: i64) -> String {
    (time::OffsetDateTime::now_utc() - time::Duration::seconds(secs))
        .format(&time::format_description::well_known::Rfc3339)
        .unwrap_or_default()
}

/// `inst_`/`ss_`/`cmd_` + 24 hex chars.
pub fn new_id(prefix: &str) -> String {
    let mut b = [0u8; 12];
    crate::auth::fill_random(&mut b);
    format!("{prefix}{}", hex::encode(b))
}
