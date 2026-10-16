use std::time::{Duration, Instant};

use thiserror::Error;

/// HTTP-level error envelope: `{"error":{"code":...,"message":...}}`
#[derive(Debug, Error)]
pub enum ApiError {
    /// 400 with a machine-readable code (`bad_payload`, `unknown_kind`, ...).
    #[error("{1}")]
    BadRequest(String, String),
    /// 401 with a machine-readable code (`invalid_credentials`, ...).
    #[error("{1}")]
    Unauthorized(String, String),
    #[error("{0}")]
    Forbidden(String),
    #[error("{0}")]
    NotFound(String),
    /// 409 with a machine-readable code (`already_initialized`, ...).
    #[error("{1}")]
    Conflict(String, String),
    #[error("{0}")]
    Gone(String),
    #[error("{0}")]
    TooManyRequests(String),
    #[error("{0}")]
    Other(String),
}

/// 409 codes we emit are a small closed set; anything else maps to `conflict`.
fn static_code(table: &'static [&'static str], code: &str, fallback: &'static str) -> &'static str {
    if let Some(c) = table.iter().find(|c| *c == &code).copied() {
        return c;
    }
    tracing::debug!(code, "unlistified auth error code");
    fallback
}

const BAD_REQUEST_CODES: &[&str] = &[
    "bad_request",
    "bad_payload",
    "unknown_kind",
    "invalid_username_or_password",
    "invalid_username",
    "invalid_email",
    "invalid_role",
    "invalid_password",
];

const UNAUTHORIZED_CODES: &[&str] = &[
    "unauthorized",
    "invalid_credentials",
    "invalid_token",
    "token_revoked",
    "token_expired",
    "account_disabled",
];

fn static_conflict(code: &str) -> &'static str {
    static_code(CONFLICT_CODES, code, "conflict")
}

const CONFLICT_CODES: &[&str] = &[
    "already_initialized",
    "already_exists",
    "capability_unsupported",
    "not_cancellable",
    "not_pending",
    "cannot_demote_self",
    "cannot_delete_self",
];

const FORBIDDEN_CODES: &[&str] = &["forbidden", "csrf_failed", "account_disabled"];

const NOT_FOUND_CODES: &[&str] = &["not_found"];

impl ApiError {
    pub fn code(&self) -> (&'static str, u16) {
        match self {
            ApiError::BadRequest(code, _) => (static_code(BAD_REQUEST_CODES, code, "bad_request"), 400),
            ApiError::Unauthorized(code, _) => (static_code(UNAUTHORIZED_CODES, code, "unauthorized"), 401),
            ApiError::Forbidden(code) => (static_code(FORBIDDEN_CODES, code, "forbidden"), 403),
            ApiError::NotFound(code) => (static_code(NOT_FOUND_CODES, code, "not_found"), 404),
            ApiError::Gone(_) => ("gone", 410),
            ApiError::Conflict(code, _) => (static_conflict(code), 409),
            ApiError::TooManyRequests(_) => ("rate_limited", 429),
            ApiError::Other(_) => ("internal_error", 500),
        }
    }

    pub fn bad_request(msg: impl Into<String>) -> Self {
        let code = msg.into();
        let message = code.clone();
        ApiError::BadRequest(code, message)
    }
    /// Rejection with a distinct machine code and a human-readable message.
    pub fn bad_request_msg(code: impl Into<String>, message: impl Into<String>) -> Self {
        ApiError::BadRequest(code.into(), message.into())
    }
    pub fn unauthorized(msg: impl Into<String>) -> Self {
        let code = msg.into();
        let message = code.clone();
        ApiError::Unauthorized(code, message)
    }
    pub fn forbidden(msg: impl Into<String>) -> Self {
        ApiError::Forbidden(msg.into())
    }
    pub fn not_found(msg: impl Into<String>) -> Self {
        ApiError::NotFound(msg.into())
    }
    pub fn gone(msg: impl Into<String>) -> Self {
        ApiError::Gone(msg.into())
    }

    pub fn conflict(code: impl Into<String>) -> Self {
        let code = code.into();
        let message = code.clone();
        ApiError::Conflict(code, message)
    }
    pub fn other(msg: impl Into<String>) -> Self {
        ApiError::Other(msg.into())
    }

    pub fn status(&self) -> u16 {
        self.code().1
    }
}

/// `FromRef`-friendly re-export so handlers can use `Result<T, ApiError>`.
impl axum::response::IntoResponse for ApiError {
    fn into_response(self) -> axum::response::Response {
        let (code, status) = self.code();
        if status >= 500 {
            tracing::error!(code = code, error = %self, "request failed");
        }
        let body = serde_json::json!({ "error": { "code": code, "message": self.to_string() } });
        (
            axum::http::StatusCode::from_u16(status).unwrap_or(axum::http::StatusCode::INTERNAL_SERVER_ERROR),
            axum::Json(body),
        )
            .into_response()
    }
}

/// Map a sqlx error into an ApiError (unique violations become conflicts).
pub fn sqlx_err(e: sqlx::Error) -> ApiError {
    match &e {
        sqlx::Error::RowNotFound => ApiError::not_found("not_found"),
        sqlx::Error::Database(db) if db.is_unique_violation() => {
            ApiError::conflict("already_exists")
        }
        other => {
            // Keep the message short but actionable (no row contents).
            tracing::error!(error = %other, "database error");
            ApiError::other(format!("database error: {other}"))
        }
    }
}

impl From<sqlx::Error> for ApiError {
    fn from(e: sqlx::Error) -> Self {
        sqlx_err(e)
    }
}

/// Generic application error (startup / infra).
#[derive(Debug, Error)]
pub enum AppError {
    #[error("configuration error: {0}")]
    Config(String),
    #[error("database error: {0}")]
    Db(String),
    #[error("io error: {0}")]
    Io(String),
    #[error("bind error: {0}")]
    Bind(String),
}

impl From<sqlx::Error> for AppError {
    fn from(e: sqlx::Error) -> Self {
        AppError::Db(e.to_string())
    }
}
impl From<std::io::Error> for AppError {
    fn from(e: std::io::Error) -> Self {
        AppError::Io(e.to_string())
    }
}

/// Sliding-window in-memory rate limiter (login: 10/min/IP per contract).
#[derive(Debug, Default)]
pub struct RateLimiter {
    inner: std::sync::Mutex<std::collections::HashMap<String, Vec<Instant>>>,
}

impl RateLimiter {
    pub fn new() -> Self {
        Self::default()
    }

    /// Returns Ok(()) when allowed, Err(()) when the limit was hit.
    pub fn check(&self, key: &str, limit: u32, window: Duration) -> Result<(), ()> {
        let now = Instant::now();
        let mut g = self.inner.lock().unwrap_or_else(|p| p.into_inner());
        let e = g.entry(key.to_string()).or_default();
        e.retain(|t| now.duration_since(*t) < window);
        if (e.len() as u32) >= limit {
            return Err(());
        }
        e.push(now);
        if g.len() > 10_000 {
            g.retain(|_, v| !v.is_empty());
        }
        Ok(())
    }
}

/// JSON body extractor with a hard size limit.
pub struct JsonLimited<T>(pub T);

impl<T, S> axum::extract::FromRequest<S> for JsonLimited<T>
where
    T: serde::de::DeserializeOwned + Send,
    S: Clone + Send + Sync + 'static,
{
    type Rejection = ApiError;

    fn from_request(
        req: axum::extract::Request,
        state: &S,
    ) -> impl std::future::Future<Output = Result<Self, Self::Rejection>> + Send {
        let _state = state.clone();
        async move {
            let (parts, body) = req.into_parts();
            let req = axum::extract::Request::from_parts(parts, body);
            let bytes = <axum::body::Bytes as axum::extract::FromRequest<S>>::from_request(req, &_state)
                .await
                .map_err(|_| ApiError::bad_request("bad_payload"))?;
            let value: serde_json::Value =
                serde_json::from_slice(&bytes).map_err(|_| ApiError::bad_request("bad_payload"))?;
            let t = T::deserialize(value).map_err(|_| ApiError::bad_request("bad_payload"))?;
            Ok(JsonLimited(t))
        }
    }
}

/// Body size limit applied to every JSON endpoint.
pub const MAX_BODY_BYTES: usize = 1024 * 1024;

/// Wrap an HTTP router with the global body size limit.
pub fn body_limit_layer() -> tower_http::limit::RequestBodyLimitLayer {
    tower_http::limit::RequestBodyLimitLayer::new(MAX_BODY_BYTES)
}

// ---------- Auth extractors ----------

use crate::model::{CSRF_COOKIE, CSRF_HEADER, SESSION_COOKIE};
use crate::state::AppState;

/// Authenticated browser user (cookie session + CSRF on unsafe methods).
impl axum::extract::FromRequestParts<AppState> for crate::model::UserOut {
    type Rejection = ApiError;

    fn from_request_parts(
        parts: &mut axum::http::request::Parts,
        state: &AppState,
    ) -> impl std::future::Future<Output = Result<Self, Self::Rejection>> + Send {
        let state = state.clone();
        async move {
        let header = parts
            .headers
            .get(axum::http::header::COOKIE)
            .and_then(|v| v.to_str().ok())
            .unwrap_or("");
        let session = crate::http::cookie_value(header, SESSION_COOKIE);
        let token = session.ok_or_else(|| ApiError::unauthorized("unauthorized"))?;
        let hash = crate::auth::sha256_hex(token);
        let row: Option<(i64, String, String, String, i64, String)> = sqlx::query_as(
            "SELECT u.id, u.username, u.email, u.role, u.disabled, u.created_at
               FROM web_sessions w JOIN users u ON u.id = w.user_id
              WHERE w.token_hash = ?1 AND w.expires_at > ?2",
        )
        .bind(&hash)
        .bind(crate::db::now_ts())
        .fetch_optional(&state.pool)
        .await
        .map_err(sqlx_err)?;
        let user: Self = match row {
            Some((id, username, email, role, disabled, created_at)) => Self {
                id,
                username,
                email,
                role,
                disabled: disabled != 0,
                created_at,
            },
            None => return Err(ApiError::unauthorized("unauthorized")),
        };
        if user.disabled {
            return Err(ApiError::unauthorized("account_disabled"));
        }

        let unsafe_method = !matches!(
            parts.method,
            axum::http::Method::GET | axum::http::Method::HEAD | axum::http::Method::OPTIONS
        );
        if unsafe_method {
            let csrf = crate::http::cookie_value(header, CSRF_COOKIE);
            let hdr = parts
                .headers
                .get(CSRF_HEADER)
                .and_then(|v| v.to_str().ok());
            if !crate::auth::csrf_matches(csrf, hdr) {
                return Err(ApiError::forbidden("csrf_failed"));
            }
        }
        Ok(user)
        }
    }
}

/// Agent bearer token -> (installation_id, user_id, agent_token row id).
pub struct BearerAuth {
    pub installation_id: String,
    pub user_id: i64,
    pub token_id: i64,
}

impl axum::extract::FromRequestParts<AppState> for BearerAuth {
    type Rejection = ApiError;

    fn from_request_parts(
        parts: &mut axum::http::request::Parts,
        state: &AppState,
    ) -> impl std::future::Future<Output = Result<Self, Self::Rejection>> + Send {
        let state = state.clone();
        async move {
        let raw = parts
            .headers
            .get(axum::http::header::AUTHORIZATION)
            .and_then(|v| v.to_str().ok())
            .and_then(|v| v.strip_prefix("Bearer "))
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .ok_or_else(|| ApiError::unauthorized("unauthorized"))?;
        let hash = crate::auth::sha256_hex(&raw);
        let row: Option<(i64, String, i64, Option<String>, Option<String>, i64)> = sqlx::query_as(
            "SELECT id, installation_id, user_id, expires_at, revoked_at, revoked_at IS NOT NULL
               FROM agent_tokens WHERE token_hash = ?1",
        )
        .bind(&hash)
        .fetch_optional(&state.pool)
        .await
        .map_err(sqlx_err)?;
        let (id, installation_id, user_id, expires_at, revoked_at, revoked) =
            row.ok_or_else(|| ApiError::unauthorized("invalid_token"))?;
        let _ = revoked_at;
        if revoked != 0 {
            return Err(ApiError::unauthorized("token_revoked"));
        }
        if expires_at
            .as_deref()
            .map(|e| e <= crate::db::now_ts().as_str())
            .unwrap_or(false)
        {
            return Err(ApiError::unauthorized("token_expired"));
        }
        let disabled: i64 = sqlx::query_scalar("SELECT disabled FROM users WHERE id = ?1")
            .bind(user_id)
            .fetch_optional(&state.pool)
            .await
            .map_err(sqlx_err)?
            .unwrap_or(1);
        if disabled != 0 {
            return Err(ApiError::forbidden("account_disabled"));
        }
        Ok(BearerAuth {
            installation_id,
            user_id,
            token_id: id,
        })
        }
    }
}

/// Resolve a browser session cookie to its user (shared by HTTP + browser WS).
pub async fn session_user(
    st: &crate::state::AppState,
    token: &str,
) -> Result<crate::model::UserOut, ApiError> {
    let hash = crate::auth::sha256_hex(token);
    let row: Option<(i64, String, String, String, i64, String)> = sqlx::query_as(
        "SELECT u.id, u.username, u.email, u.role, u.disabled, u.created_at
           FROM web_sessions w JOIN users u ON u.id = w.user_id
          WHERE w.token_hash = ?1 AND w.expires_at > ?2",
    )
    .bind(&hash)
    .bind(crate::db::now_ts())
    .fetch_optional(&st.pool)
    .await
    .map_err(sqlx_err)?;
    let (id, username, email, role, disabled, created_at) =
        row.ok_or_else(|| ApiError::unauthorized("unauthorized"))?;
    if disabled != 0 {
        return Err(ApiError::unauthorized("account_disabled"));
    }
    Ok(crate::model::UserOut {
        id,
        username,
        email,
        role,
        disabled: false,
        created_at,
    })
}
