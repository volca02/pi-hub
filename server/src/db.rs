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
    // v3: presence gauges die with the process. The gauges table is the
    // truth; the busy=0 UPDATE below is its legacy projection.
    sqlx::query("DELETE FROM gauges WHERE class = 'presence'")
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

/// One online snapshot: `VACUUM INTO` writes a complete, WAL-consistent
/// copy as a single statement, so disaster recovery is one file copied onto
/// the db path - no WAL race, no podman cp of a mid-write database. Files
/// carry sortable timestamps and the directory is pruned to `keep`.
pub async fn snapshot_backup(
    pool: &SqlitePool,
    dir: &std::path::Path,
    keep: u32,
) -> Result<std::path::PathBuf, AppError> {
    std::fs::create_dir_all(dir).map_err(|e| AppError::Db(format!("backup dir: {e}")))?;
    let tmp = dir.join("pi-hub.snapshot.tmp");
    let _ = std::fs::remove_file(&tmp);
    sqlx::query("VACUUM INTO ?1")
        .bind(tmp.to_string_lossy().to_string())
        .execute(pool)
        .await
        .map_err(|e| AppError::Db(format!("vacuum into: {e}")))?;
    let stamp: String = now_ts()
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() { c } else { '-' })
        .collect();
    let final_path = dir.join(format!("pihub-{stamp}.db"));
    std::fs::rename(&tmp, &final_path).map_err(|e| AppError::Db(format!("backup rename: {e}")))?;
    prune_backups(dir, keep)?;
    Ok(final_path)
}

/// Keep the newest `keep` snapshots named pihub-*.db (timestamps sort
/// lexicographically); return how many died. Foreign files are untouchable.
pub fn prune_backups(dir: &std::path::Path, keep: u32) -> std::io::Result<usize> {
    let mut names: Vec<String> = std::fs::read_dir(dir)?
        .filter_map(|e| e.ok())
        .map(|e| e.file_name().to_string_lossy().to_string())
        .filter(|n| n.starts_with("pihub-") && n.ends_with(".db"))
        .collect();
    names.sort();
    let mut dead = 0;
    if names.len() > keep as usize {
        for n in &names[..names.len() - keep as usize] {
            if std::fs::remove_file(dir.join(n)).is_ok() {
                dead += 1;
            }
        }
    }
    Ok(dead)
}

/// `inst_`/`ss_`/`cmd_` + 24 hex chars.
/// The hub's durable identity: minted once, survives every restart, never
/// derived from anything that moves (hostname, db path). Peers key replicas
/// and loop-guard on it.
pub async fn hub_id(pool: &SqlitePool) -> Result<String, AppError> {
    let existing: Option<String> =
        sqlx::query_scalar("SELECT value FROM meta WHERE key = 'hub_id'")
            .fetch_optional(pool)
            .await?;
    if let Some(id) = existing {
        return Ok(id);
    }
    let id = new_id("hub");
    sqlx::query("INSERT INTO meta(key, value) VALUES('hub_id', ?1) ON CONFLICT(key) DO NOTHING")
        .bind(&id)
        .execute(pool)
        .await?;
    tracing::info!(hub_id = %id, "hub identity minted");
    Ok(id)
}

pub fn new_id(prefix: &str) -> String {
    let mut b = [0u8; 12];
    crate::auth::fill_random(&mut b);
    format!("{prefix}{}", hex::encode(b))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    // regression: bug69 - online VACUUM INTO snapshots reopen and prune to N
    async fn snapshot_backup_copies_live_data_and_prunes_old_files() {
        let dir = std::env::temp_dir().join(format!("pihub-bkp-{}", new_id("")));
        let cfg_url = format!("sqlite://{}/hub.db?mode=rwc", dir.display());
        let pool = connect(&cfg_url, 1).await.unwrap();
        sqlx::query("INSERT INTO users (username, email, password_hash, role) VALUES ('u', 'u@x', 'x', 'admin')")
            .execute(&pool)
            .await
            .unwrap();

        let bdir = dir.join("backups");
        let file = snapshot_backup(&pool, &bdir, 5).await.unwrap();
        assert!(file.exists());

        // the snapshot is a real, openable database that contains the write
        let check = connect(&format!("sqlite://{}", file.display()), 1).await.unwrap();
        let n: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM users WHERE username='u'")
            .fetch_one(&check)
            .await
            .unwrap();
        assert_eq!(n, 1);
        check.close().await;

        // pruning is date-name driven; plant files and count survivors
        for day in ["01", "02", "03"] {
            std::fs::write(bdir.join(format!("pihub-2026-09-{day}T000000Z.db")), b"x").unwrap();
        }
        std::fs::write(bdir.join("unrelated.txt"), b"x").unwrap();
        let dead = prune_backups(&bdir, 2).unwrap();
        // keep=2 of four: the two oldest planted files die
        assert_eq!(dead, 2);
        assert!(!bdir.join("pihub-2026-09-01T000000Z.db").exists());
        assert!(bdir.join("pihub-2026-09-03T000000Z.db").exists());
        assert!(bdir.join("unrelated.txt").exists());
        pool.close().await;
        let _ = std::fs::remove_dir_all(dir);
    }
}
