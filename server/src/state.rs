use std::sync::Arc;

use sqlx::SqlitePool;
use tokio::sync::broadcast;

use crate::agents::Registry;
use crate::config::Config;
use crate::error::AppError;
use crate::fanout::Fanout;
use crate::model::FanMsg;

type UserSet = Arc<std::sync::Mutex<std::collections::HashSet<i64>>>;

/// (installation_id, native_id) -> session_id, populated on hello upsert and
/// refreshed whenever a session id is (re)solved. Hot-path event ingest must
/// not re-upsert/re-SELECT the session for every streamed delta.
type SessionIds = Arc<std::sync::Mutex<std::collections::HashMap<(String, String), String>>>;

#[derive(Clone)]
pub struct AppState {
    pub cfg: Config,
    pub pool: SqlitePool,
    pub agents: Arc<Registry>,
    pub fanout: Fanout,
    /// Users whose installation list changed and who need an `installation.upsert`
    /// replay on their next browser connection (`-1` = every user).
    dirty: UserSet,
    pub session_ids: SessionIds,
    pub queue_tx: Arc<tokio::sync::mpsc::UnboundedSender<String>>,
    queue_rx:
        Arc<std::sync::Mutex<Option<tokio::sync::mpsc::UnboundedReceiver<String>>>>,
    pub limits: Arc<crate::error::RateLimiter>,
    /// This hub's durable identity ('hub_...'), minted at first boot.
    pub hub_id: String,
    /// Session ids whose data changed locally; the peer manager debounces
    /// these into ref advertisements on the dial links. No peers = no
    /// subscribers = sending is a no-op: federation stays fully dormant.
    pub peer_tx: Arc<tokio::sync::broadcast::Sender<String>>,
}

impl AppState {
    pub async fn connect(cfg: Config) -> Result<Self, AppError> {
        Self::build(cfg).await
    }

    pub async fn build(cfg: Config) -> Result<Self, AppError> {
        let max_conn = cfg.max_conn.max(1);
        let pool = crate::db::connect(&cfg.database_url, max_conn).await?;
        let (tx, _rx) = broadcast::channel::<Arc<FanMsg>>(2048);
        let (qtx, qrx) = tokio::sync::mpsc::unbounded_channel::<String>();
        let (ptx, _prx) = tokio::sync::broadcast::channel::<String>(1024);
        drop(_prx);
        let hub_id = crate::db::hub_id(&pool).await?;
        // Boot sweep: live links do not survive a restart, so stale 'up'
        // rows must not 409 the peer's reconnect at the door (same lesson
        // as presence: state about a connection lives with the connection).
        let swept: u64 = sqlx::query(
            "UPDATE peers SET state = 'down' WHERE state IN ('up','connecting')",
        )
        .execute(&pool)
        .await
        .map(|r| r.rows_affected())
        .unwrap_or(0);
        if swept > 0 {
            tracing::info!(swept, "stale peer link states reset at boot");
        }
        // Browser subscribers attach on demand; the dummy receiver is dropped.
        drop(_rx);
        Ok(Self {
            cfg,
            pool,
            agents: Arc::new(Registry::default()),
            fanout: Fanout::new(tx),
            dirty: Arc::new(std::sync::Mutex::new(std::collections::HashSet::new())),
            session_ids: Arc::new(std::sync::Mutex::new(std::collections::HashMap::new())),
            queue_tx: Arc::new(qtx),
            queue_rx: Arc::new(std::sync::Mutex::new(Some(qrx))),
            limits: Arc::new(crate::error::RateLimiter::new()),
            hub_id,
            peer_tx: Arc::new(ptx),
        })
    }

    /// Start background dispatch + retention ticks.
    pub fn spawn_background(&self) {
        let s = self.clone();
        let interval = self.cfg.dispatch_tick_secs.max(1);
        tokio::spawn(async move {
            let mut t = tokio::time::interval(std::time::Duration::from_secs(interval));
            loop {
                t.tick().await;
                crate::dispatch::dispatch_all(&s).await;
            }
        });
        let s = self.clone();
        let interval = self.cfg.retention_tick_secs.max(30);
        tokio::spawn(async move {
            let mut t = tokio::time::interval(std::time::Duration::from_secs(interval));
            loop {
                t.tick().await;
                crate::events::retention_prune(&s).await;
                crate::events::auto_archive(&s.pool, s.cfg.archive_after_days).await;
            }
        });
        let s = self.clone();
        let interval = self.cfg.backup_interval_secs;
        if interval > 0 {
            tokio::spawn(async move {
                let mut t = tokio::time::interval(std::time::Duration::from_secs(interval));
                loop {
                    t.tick().await;
                    let dir = match crate::db::url_path(&s.cfg.database_url)
                        .and_then(|p| std::path::Path::new(&p).parent().map(|d| d.to_path_buf()))
                    {
                        Some(parent) => parent.join("backups"),
                        None => std::path::PathBuf::new(),
                    };
                    let dir = match &s.cfg.backup_dir {
                        Some(explicit) => std::path::PathBuf::from(explicit),
                        None if !dir.as_os_str().is_empty() => dir.clone(),
                        None => {
                            tracing::warn!("backups configured but db path has no directory; skipping");
                            continue;
                        }
                    };
                    match crate::db::snapshot_backup(&s.pool, &dir, s.cfg.backup_keep).await {
                        Ok(f) => tracing::info!(file = %f.display(), "online backup written"),
                        Err(e) => tracing::warn!(error = %e, "online backup failed"),
                    }
                }
            });
        }
        crate::peers::spawn_manager(self.clone());
        let s = self.clone();
        let mut rx = self.queue_rx.lock().unwrap_or_else(|p| p.into_inner()).take();
        tokio::spawn(async move {
            if let Some(rx) = rx.take() {
                crate::dispatch::run_consumer(s, rx).await;
            }
        });
    }

    pub fn mark_dirty(&self, user_id: Option<i64>) {
        let mut g = self.dirty.lock().unwrap_or_else(|p| p.into_inner());
        match user_id {
            Some(u) => {
                g.insert(u);
            }
            None => {
                g.insert(-1);
            }
        }
    }

    pub fn take_dirty(&self, user_id: i64) -> bool {
        let g = self.dirty.lock().unwrap_or_else(|p| p.into_inner());
        g.contains(&-1) || g.contains(&user_id)
    }
}

/// Convenience builder: opens the pool, applies migrations, returns state.
pub async fn build(cfg: Config) -> Result<AppState, AppError> {
    AppState::build(cfg).await
}
