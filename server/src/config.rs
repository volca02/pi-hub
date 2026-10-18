use std::env;

use crate::error::AppError;

pub const VERSION: &str = env!("CARGO_PKG_VERSION");

#[derive(Debug, Clone, PartialEq)]
pub struct Config {
    /// `PI_HUB_BIND` — socket address to listen on.
    pub bind: String,
    /// `PI_HUB_PUBLIC_URL`
    pub public_url: Option<String>,
    /// `PI_HUB_DATABASE_URL`
    pub database_url: String,
    /// `PI_HUB_TRUST_PROXY`
    pub trust_proxy: bool,
    /// `PI_HUB_COOKIE_SECURE`
    pub cookie_secure: bool,
    /// `PI_HUB_MAX_EVENT_BYTES` — max accepted JSON frame size (policy limit).
    pub max_event_bytes: usize,
    /// `PI_HUB_INSTALL_SCRIPT` — explicit path to install.sh.
    pub install_script_path: Option<String>,
    /// `PI_HUB_WEB_DIST` — on-disk web assets override (dev); None = embedded.
    pub web_dist: Option<String>,
    /// `PI_HUB_WEB_SESSION_TTL_SECS`
    pub web_session_ttl_secs: i64,
    /// `PI_HUB_HEARTBEAT_INTERVAL_MS`
    pub heartbeat_interval_ms: u64,
    /// `PI_HUB_LOGIN_RATE_LIMIT` — login attempts per minute per IP.
    pub login_rate_limit: u32,
    /// `PI_HUB_WS_TRUSTED_ORIGINS` — colon/comma separated extra allowed WS origins.
    pub ws_extra_origins: Vec<String>,
    /// `PI_HUB_DISPATCH_TICK_SECS`
    pub dispatch_tick_secs: u64,
    /// `PI_HUB_RETENTION_TICK_SECS`
    pub retention_tick_secs: u64,
    /// `PI_HUB_RETENTION_HOURS`
    pub retention_hours: i64,
    /// `PI_HUB_RETENTION_MAX_ROWS` — rows/session before pruning transient events.
    pub retention_max_rows: i64,
    /// `PI_HUB_BACKUP_DIR` — online backup directory; default: backups/ beside the db file.
    pub backup_dir: Option<String>,
    /// `PI_HUB_BACKUP_INTERVAL_SECS` — VACUUM INTO cadence; 0 disables backups.
    pub backup_interval_secs: u64,
    /// `PI_HUB_BACKUP_KEEP` — timestamped snapshots kept before the oldest dies.
    pub backup_keep: u32,
    /// `PI_HUB_ARCHIVE_AFTER_DAYS` — auto-archive sessions idle this long; 0 disables.
    pub archive_after_days: i64,
    /// SQLite pool size (1 in tests, so writes are fully serialized).
    pub max_conn: u32,
    /// On-disk SPA directory used when serving `../web/dist` from a source tree
    /// (tests); the release binary embeds it instead.
    pub web_dist_path: std::path::PathBuf,
}

impl Default for Config {
    fn default() -> Self {
        Self {
            bind: "127.0.0.1:8080".into(),
            public_url: None,
            database_url: "sqlite://data/pi-hub.db?mode=rwc".into(),
            trust_proxy: false,
            cookie_secure: false,
            max_event_bytes: 65536,
            install_script_path: None,
            web_dist: None,
            web_session_ttl_secs: 60 * 60 * 24 * 14,
            heartbeat_interval_ms: 15_000,
            login_rate_limit: 10,
            ws_extra_origins: Vec::new(),
            dispatch_tick_secs: 15,
            retention_tick_secs: 600,
            retention_hours: 24,
            retention_max_rows: 20_000,
            backup_dir: None,
            backup_interval_secs: 6 * 3600,
            backup_keep: 28,
            archive_after_days: 0,
            max_conn: 10,
            web_dist_path: std::path::PathBuf::from("../web/dist"),
        }
    }
}

fn bool_env(v: &str) -> bool {
    matches!(
        v.trim().to_ascii_lowercase().as_str(),
        "1" | "true" | "yes" | "on"
    )
}

impl Config {
    pub fn from_env() -> Result<Self, AppError> {
        Self::from_overrides(&[])
    }

    /// Read `PI_HUB_*` env vars, then apply explicit `overrides` (used by tests).
    pub fn from_overrides(overrides: &[(&str, Option<String>)]) -> Result<Self, AppError> {
        let mut cfg = Self::default();
        let mut set = |key: &str, apply: &mut dyn FnMut(&mut Self, &str)| {
            if let Some(v) = env::var(key).ok().filter(|v| !v.trim().is_empty()) {
                apply(&mut cfg, v.as_str());
            }
        };
        set("PI_HUB_BIND", &mut |c, v| c.bind = v.to_string());
        set("PI_HUB_PUBLIC_URL", &mut |c, v| {
            c.public_url = Some(v.trim_end_matches('/').to_string())
        });
        set("PI_HUB_DATABASE_URL", &mut |c, v| c.database_url = v.to_string());
        set("PI_HUB_TRUST_PROXY", &mut |c, v| c.trust_proxy = bool_env(v));
        set("PI_HUB_COOKIE_SECURE", &mut |c, v| {
            c.cookie_secure = bool_env(v)
        });
        set("PI_HUB_MAX_EVENT_BYTES", &mut |c, v| {
            c.max_event_bytes = v.parse().unwrap_or(c.max_event_bytes)
        });
        set("PI_HUB_INSTALL_SCRIPT", &mut |c, v| {
            c.install_script_path = Some(v.to_string())
        });
        set("PI_HUB_WEB_DIST", &mut |c, v| c.web_dist = Some(v.to_string()));
        set("PI_HUB_WEB_SESSION_TTL_SECS", &mut |c, v| {
            c.web_session_ttl_secs = v.parse().unwrap_or(c.web_session_ttl_secs)
        });
        set("PI_HUB_HEARTBEAT_INTERVAL_MS", &mut |c, v| {
            c.heartbeat_interval_ms = v.parse().unwrap_or(c.heartbeat_interval_ms)
        });
        set("PI_HUB_LOGIN_RATE_LIMIT", &mut |c, v| {
            c.login_rate_limit = v.parse().unwrap_or(c.login_rate_limit)
        });
        set("PI_HUB_WS_TRUSTED_ORIGINS", &mut |c, v| {
            c.ws_extra_origins = v
                .split([',', ' '])
                .map(|s| s.trim().trim_end_matches('/').to_string())
                .filter(|s| !s.is_empty())
                .collect();
        });
        set("PI_HUB_DISPATCH_TICK_SECS", &mut |c, v| {
            c.dispatch_tick_secs = v.parse().unwrap_or(c.dispatch_tick_secs)
        });
        set("PI_HUB_RETENTION_TICK_SECS", &mut |c, v| {
            c.retention_tick_secs = v.parse().unwrap_or(c.retention_tick_secs)
        });
        set("PI_HUB_RETENTION_HOURS", &mut |c, v| {
            c.retention_hours = v.parse().unwrap_or(c.retention_hours)
        });
        set("PI_HUB_RETENTION_MAX_ROWS", &mut |c, v| {
            c.retention_max_rows = v.parse().unwrap_or(c.retention_max_rows)
        });
        set("PI_HUB_BACKUP_DIR", &mut |c, v| c.backup_dir = Some(v.to_string()));
        set("PI_HUB_BACKUP_INTERVAL_SECS", &mut |c, v| {
            c.backup_interval_secs = v.parse().unwrap_or(c.backup_interval_secs)
        });
        set("PI_HUB_BACKUP_KEEP", &mut |c, v| {
            c.backup_keep = v.parse().unwrap_or(c.backup_keep)
        });
        set("PI_HUB_ARCHIVE_AFTER_DAYS", &mut |c, v| {
            c.archive_after_days = v.parse().unwrap_or(c.archive_after_days)
        });

        for (k, v) in overrides.iter() {
            let v = v.as_deref();
            match (*k, v) {
                ("bind", Some(v)) => cfg.bind = v.to_string(),
                ("database_url", Some(v)) => cfg.database_url = v.to_string(),
                ("cookie_secure", Some(v)) => cfg.cookie_secure = bool_env(v),
                ("max_event_bytes", Some(v)) => {
                    cfg.max_event_bytes = v.parse().unwrap_or(cfg.max_event_bytes)
                }
                ("dispatch_tick_secs", Some(v)) => {
                    cfg.dispatch_tick_secs = v.parse().unwrap_or(cfg.dispatch_tick_secs)
                }
                ("install_script_path", v) => cfg.install_script_path = v.map(|s| s.to_string()),
                ("web_dist", v) => cfg.web_dist = v.map(|s| s.to_string()),
                ("public_url", v) => cfg.public_url = v.map(|s| s.to_string()),
                ("max_conn", Some(v)) => cfg.max_conn = v.parse().unwrap_or(cfg.max_conn),
                _ => {}
            }
        }
        Ok(cfg)
    }

    /// Paths tried for `GET /api/v1/install.sh`, in priority order:
    /// explicit env override, then `installer/install.sh` relative to the crate
    /// (dev checkout layout), then relative to the binary's directory.
    pub fn install_script_candidates(&self) -> Vec<String> {
        let mut out = Vec::new();
        if let Some(p) = &self.install_script_path {
            out.push(p.clone());
        }
        out.push("../installer/install.sh".to_string());
        if let Ok(exe) = std::env::current_exe() {
            if let Some(dir) = exe.parent() {
                out.push(
                    dir.join("../../installer/install.sh")
                        .to_string_lossy()
                        .into_owned(),
                );
                out.push(
                    dir.join("../installer/install.sh")
                        .to_string_lossy()
                        .into_owned(),
                );
            }
        }
        out
    }
}
