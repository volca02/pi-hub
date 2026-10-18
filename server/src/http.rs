use std::sync::Arc;

use axum::body::Body;
use axum::extract::{ConnectInfo, Path, Query, State};
use axum::http::{header, HeaderMap, HeaderValue, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::Router;
use rust_embed::Embed;
use serde::Deserialize;
use serde_json::{json, Value};

use crate::agents::RtKey;
use crate::db::{new_id, now_ts, ts_minus_secs};
use crate::error::{sqlx_err, ApiError, JsonLimited};
use crate::model::*;
use crate::state::AppState;

/// Embedded extension sources, served so `curl | sh` installs work against
/// a running hub without a repo checkout.
#[derive(Embed)]
#[folder = "../extension/src"]
struct ExtSrc;

/// Embedded SPA build (`web/dist`).
#[derive(Embed)]
#[folder = "../web/dist"]
struct Embedded;

// ---------------------------------------------------------------- router

pub fn router(state: AppState) -> Router {
    let api = Router::new()
        .route("/init", post(h_init))
        .route("/login", post(h_login))
        .route("/logout", post(h_logout))
        .route("/me", get(h_me))
        .route("/users", get(h_users_list).post(h_users_create))
        .route("/users/{id}", axum::routing::patch(h_users_patch).delete(h_users_delete))
        .route("/tokens", get(h_tokens_list).post(h_tokens_create))
        .route("/tokens/{id}/revoke", post(h_token_revoke))
        .route("/installations", get(h_installations))
        .route("/installations/{id}/revoke", post(h_installation_revoke))
        .route("/sessions", get(h_sessions))
        .route("/sessions/{id}", get(h_session_get))
        .route("/sessions/{id}/events", get(h_session_events))
        .route("/sessions/{id}/search", get(h_session_search))
        .route("/sessions/{id}/archive", post(h_session_archive))
        .route("/sessions/{id}/resync", post(h_session_resync))
        .route(
            "/sessions/{id}/commands",
            get(h_session_commands).post(h_command_create),
        )
        .route("/commands/{id}/cancel", post(h_command_cancel))
        .route("/commands/{id}/move", post(h_command_move))
        .route("/healthz", get(h_healthz))
        .route("/readyz", get(h_readyz))
        .route("/version", get(h_version))
        .route("/install.sh", get(h_install_sh))
        .route("/ext/src/{name}", get(h_ext_src))
        .route("/ext/manifest", get(h_ext_manifest))
        .route("/peers", get(h_peers).post(h_peers_create))
        .route("/peers/{id}", axum::routing::delete(h_peers_delete))
        .route("/peer/ws", get(h_ws_peer))
        .route("/agent/ws", get(crate::ws_agent::h_agent_ws))
        .route("/browser/ws", get(crate::ws_browser::h_browser_ws));

    // Body cap for JSON endpoints (WebSocket routes are exempt).
    let api = api.layer(crate::error::body_limit_layer());

    Router::new()
        // Spec §3: /healthz and /readyz also at the top level (container probes).
        .route("/healthz", get(h_healthz))
        .route("/readyz", get(h_readyz))
        .nest("/api/v1", api)
        // Everything that is not the API is the SPA (index.html fallback).
        .fallback(spa)
        .with_state(state)
}

// ------------------------------------------------------------ federation
// Peer link ingress (direction=accept rows) + the pairing registry.
// The link protocol itself lives in peers.rs.

async fn h_ws_peer(
    State(st): State<AppState>,
    headers: HeaderMap,
    uri: axum::http::Uri,
    ws: axum::extract::ws::WebSocketUpgrade,
) -> Response {
    // Same secret recipe as the agent WS: header or ?auth= query (the token
    // alphabet is url-safe, no encoding surprises).
    let secret = headers
        .get(header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.strip_prefix("Bearer "))
        .map(String::from)
        .or_else(|| {
            uri.query().and_then(|q| {
                q.split('&')
                    .find_map(|kv| kv.strip_prefix("auth="))
                    .map(String::from)
            })
        });
    let Some(secret) = secret else {
        return json_resp(StatusCode::UNAUTHORIZED, &json!({"error": "unauthorized"}));
    };
    match crate::peers::accept_auth(&st.pool, &secret).await {
        None => json_resp(StatusCode::UNAUTHORIZED, &json!({"error": "unauthorized"})),
        Some(p) if p.state == "up" => {
            // one live link per pairing: the second would fight for the same
            // replica rows for no benefit
            json_resp(StatusCode::CONFLICT, &json!({"error": "peer_already_linked"}))
        }
        Some(p) => {
            // peer frames are 400-entry chain chunks: megabytes, not the
            // 64KB tungstenite default (which closed the link on every
            // big-session push - found pairing real hubs, tests only ever
            // pushed tiny entries)
            ws.max_message_size(crate::peers::PEER_MAX_FRAME)
                .on_upgrade(move |socket| crate::peers::run_link(st, p, crate::peers::Skt::Axum(socket)))
        }
    }
}

async fn h_peers(State(st): State<AppState>, _user: UserOut) -> Result<Response, ApiError> {
    Ok(json_resp(
        StatusCode::OK,
        &json!({ "peers": crate::peers::list_peers(&st.pool).await }),
    ))
}

#[derive(serde::Deserialize)]
struct PeerCreateIn {
    label: String,
    direction: String,
    #[serde(default)]
    endpoint: Option<String>,
    /// required for direction=dial: the secret the other hub minted
    #[serde(default)]
    secret: Option<String>,
}

async fn h_peers_create(
    State(st): State<AppState>,
    user: UserOut,
    JsonLimited(body): JsonLimited<PeerCreateIn>,
) -> Result<Response, ApiError> {
    match crate::peers::create_peer(
        &st.pool,
        user.id,
        &body.label,
        &body.direction,
        body.endpoint.as_deref(),
        body.secret.as_deref(),
    )
    .await
    {
        None => Err(ApiError::bad_request_msg(
            "invalid_peer",
            "label + direction required; dial needs endpoint + the peer's secret",
        )),
        Some((id, secret)) => {
            // The secret appears exactly once, ever - same discipline as
            // machine tokens. Hand-carry it to the other hub.
            Ok(json_resp(StatusCode::CREATED, &json!({"id": id, "secret": secret})))
        }
    }
}

async fn h_peers_delete(
    State(st): State<AppState>,
    _user: UserOut,
    Path(id): Path<String>,
) -> Result<Response, ApiError> {
    if crate::peers::delete_peer(&st.pool, &id).await {
        Ok(json_resp(StatusCode::OK, &json!({"deleted": id})))
    } else {
        Err(ApiError::not_found("not_found"))
    }
}

// ---------------------------------------------------------------- helpers

pub(crate) fn cookie_value<'a>(header: &'a str, name: &str) -> Option<&'a str> {
    header.split(';').find_map(|p| {
        let p = p.trim();
        let mut kv = p.splitn(2, '=');
        match (kv.next(), kv.next()) {
            (Some(k), Some(v)) if k == name => Some(v),
            _ => None,
        }
    })
}

fn cookie(name: &str, value: &str, http_only: bool, secure: bool, max_age: i64) -> HeaderValue {
    let mut s = format!("{name}={value}; Path=/; SameSite=Lax; Max-Age={max_age}");
    if http_only {
        s.push_str("; HttpOnly");
    }
    if secure {
        s.push_str("; Secure");
    }
    HeaderValue::try_from(s).unwrap_or_else(|_| HeaderValue::from_static(""))
}

fn session_cookies(token: &str, csrf: &str, secure: bool, max_age: i64) -> Vec<HeaderValue> {
    vec![
        cookie(SESSION_COOKIE, token, true, secure, max_age),
        cookie(CSRF_COOKIE, csrf, false, secure, max_age),
    ]
}

fn logout_cookies() -> Vec<HeaderValue> {
    vec![
        cookie(SESSION_COOKIE, "", true, false, 0),
        cookie(CSRF_COOKIE, "", false, false, 0),
    ]
}

fn json_resp<T: serde::Serialize>(status: StatusCode, body: &T) -> Response {
    let mut resp = (status, axum::Json(body)).into_response();
    resp.headers_mut()
        .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    resp
}

// ---------------------------------------------------------------- queries

/// Public user columns (never the password hash).
#[derive(sqlx::FromRow, Debug)]
struct UserRow {
    id: i64,
    username: String,
    email: String,
    role: String,
    disabled: i64,
    created_at: String,
}

impl From<UserRow> for UserOut {
    fn from(r: UserRow) -> Self {
        UserOut {
            id: r.id,
            username: r.username,
            email: r.email,
            role: r.role,
            disabled: r.disabled != 0,
            created_at: r.created_at,
        }
    }
}

async fn get_user(pool: &sqlx::SqlitePool, id: i64) -> Result<UserOut, ApiError> {
    sqlx::query_as::<_, UserRow>(
        "SELECT id, username, email, role, disabled, created_at FROM users WHERE id = ?1",
    )
    .bind(id)
    .fetch_optional(pool)
    .await
    .map_err(sqlx_err)?
    .map(UserOut::from)
    .ok_or_else(|| ApiError::not_found("not_found"))
}

#[derive(sqlx::FromRow, Debug)]
pub(crate) struct SessionRow {
    id: String,
    installation_id: String,
    owner_user_id: i64,
    native_id: String,
    name: Option<String>,
    cwd: Option<String>,
    model: Option<String>,
    thinking_level: Option<String>,
    context_used: Option<i64>,
    context_max: Option<i64>,
    active_runtime_id: Option<String>,
    archived: i64,
    busy: i64,
    updated_at: String,
    parent_session_id: Option<String>,
    agent_id: Option<String>,
    agent_type: Option<String>,
    #[sqlx(default)]
    origin_hub_id: String,
}

async fn session_row(pool: &sqlx::SqlitePool, id: &str) -> Result<SessionRow, ApiError> {
    sqlx::query_as::<_, SessionRow>(
        "SELECT id, installation_id, owner_user_id, native_id, name, cwd, model, thinking_level,
                context_used, context_max, active_runtime_id, archived, busy, updated_at,
                parent_session_id, agent_id, agent_type, origin_hub_id
           FROM sessions WHERE id = ?1",
    )
    .bind(id)
    .fetch_optional(pool)
    .await
    .map_err(sqlx_err)?
    .ok_or_else(|| ApiError::not_found("not_found"))
}

/// ACL: owners see their own rows; admins manage accounts but do not read others' conversations.
pub(crate) async fn session_authorized(
    st: &AppState,
    user: &UserOut,
    session_id: &str,
) -> Result<SessionRow, ApiError> {
    let row = session_row(&st.pool, session_id).await?;
    if row.owner_user_id != user.id {
        return Err(ApiError::not_found("not_found"));
    }
    Ok(row)
}

pub(crate) async fn session_summary(
    st: &AppState,
    session_id: &str,
) -> Result<SessionSummaryOut, ApiError> {
    let row = session_row(&st.pool, session_id).await?;
    let machine: Option<String> =
        sqlx::query_scalar("SELECT machine_name FROM installations WHERE id = ?1")
            .bind(&row.installation_id)
            .fetch_optional(&st.pool)
            .await
            .map_err(sqlx_err)?;
    let last_event: Option<String> = sqlx::query_scalar(
        "SELECT created_at FROM session_events WHERE session_id = ?1 ORDER BY id DESC LIMIT 1",
    )
    .bind(session_id)
    .fetch_optional(&st.pool)
    .await
    .map_err(sqlx_err)?;
    let pending: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM commands WHERE session_id = ?1 AND status = 'pending'",
    )
    .bind(session_id)
    .fetch_optional(&st.pool)
    .await
    .map_err(sqlx_err)?
    .unwrap_or(0);

    let (runtime, gap) = match &row.active_runtime_id {
        Some(rt) => {
            let r: Option<(i64, Option<i64>)> = sqlx::query_as(
                "SELECT epoch, gap_from FROM runtimes WHERE runtime_id = ?1",
            )
            .bind(rt)
            .fetch_optional(&st.pool)
            .await
            .map_err(sqlx_err)?;
            let connected = st.agents.has_runtime(&row.installation_id, rt);
            (connected, r.and_then(|x| x.1).is_some())
        }
        None => (false, false),
    };
    let archived = row.archived != 0;
    let state = if archived {
        "inactive"
    } else if runtime {
        "active"
    } else {
        "offline"
    };
    Ok(SessionSummaryOut {
        id: row.id.clone(),
        installation_id: row.installation_id.clone(),
        machine_name: machine,
        native_id: row.native_id.clone(),
        name: row.name.clone(),
        cwd: row.cwd.clone(),
        model: row.model.clone(),
        thinking_level: row.thinking_level.clone(),
        context_used: row.context_used,
        context_max: row.context_max,
        archived,
        active: runtime && !archived,
        state: state.to_string(),
        updated_at: row.updated_at.clone(),
        last_event_at: last_event,
        gap,
        pending_commands: pending,
        busy: row.busy != 0,
        parent_session_id: row.parent_session_id.clone(),
        parent_name: match &row.parent_session_id {
            Some(pid) => sqlx::query_scalar("SELECT name FROM sessions WHERE id = ?1")
                .bind(pid)
                .fetch_optional(&st.pool)
                .await
                .unwrap_or(None)
                .flatten(),
            None => None,
        },
        agent_id: row.agent_id.clone(),
        agent_type: row.agent_type.clone(),
        origin_hub_id: row.origin_hub_id.clone(),
        origin_label: if row.origin_hub_id.is_empty() {
            None
        } else {
            sqlx::query_scalar("SELECT label FROM peers WHERE hub_id = ?1")
                .bind(&row.origin_hub_id)
                .fetch_optional(&st.pool)
                .await
                .unwrap_or(None)
        },
        origin_reachable: if row.origin_hub_id.is_empty() {
            true
        } else {
            sqlx::query_scalar::<_, String>("SELECT state FROM peers WHERE hub_id = ?1")
                .bind(&row.origin_hub_id)
                .fetch_optional(&st.pool)
                .await
                .unwrap_or(None)
                .as_deref()
                == Some("up")
        },
    })
}

pub(crate) async fn broadcast_session(st: &AppState, session_id: &str) {
    // Federation hook: local changes become debounced ref advertisements.
    // No peers = no subscribers = send() is a no-op; the subsystem stays
    // fully dormant on standalone hubs.
    let _ = st.peer_tx.send(session_id.to_string());
    if let Ok(s) = session_summary(st, session_id).await {
        let owner = match session_row(&st.pool, session_id).await {
            Ok(r) => r.owner_user_id,
            Err(_) => -1,
        };
        st.fanout.publish(FanMsg::Session {
            owner: Some(owner),
            session: s,
        });
    }
}

async fn installation_out(st: &AppState, installation_id: &str) -> Result<InstallationOut, ApiError> {
    #[derive(sqlx::FromRow)]
    struct Inst {
        id: String,
        machine_name: Option<String>,
        created_at: String,
        revoked_at: Option<String>,
        last_seen_at: Option<String>,
    }
    let inst = sqlx::query_as::<_, Inst>(
        "SELECT id, machine_name, created_at, revoked_at, last_seen_at FROM installations WHERE id = ?1",
    )
    .bind(installation_id)
    .fetch_optional(&st.pool)
    .await
    .map_err(sqlx_err)?
    .ok_or_else(|| ApiError::not_found("not_found"))?;

    #[derive(sqlx::FromRow)]
    struct Rt {
        runtime_id: String,
        epoch: i64,
        extension_version: Option<String>,
        pi_version: Option<String>,
        capabilities: String,
        last_heartbeat_at: Option<String>,
        gap_from: Option<i64>,
        disconnected_at: Option<String>,
    }
    let rts = sqlx::query_as::<_, Rt>(
        "SELECT runtime_id, epoch, extension_version, pi_version, capabilities, last_heartbeat_at,
                gap_from, disconnected_at
           FROM runtimes WHERE installation_id = ?1 ORDER BY epoch DESC, runtime_id",
    )
    .bind(installation_id)
    .fetch_all(&st.pool)
    .await
    .map_err(sqlx_err)?;

    let live = st.agents.connected_runtime_ids(installation_id);
    let runtimes = rts
        .into_iter()
        .map(|r| {
            let caps: Vec<String> =
                serde_json::from_str(&r.capabilities).unwrap_or_default();
            let connected = live.contains(&r.runtime_id) && r.disconnected_at.is_none();
            RuntimeOut {
                runtime_id: r.runtime_id,
                epoch: r.epoch,
                connected,
                extension_version: r.extension_version,
                pi_version: r.pi_version,
                capabilities: caps,
                last_heartbeat_at: r.last_heartbeat_at,
                gap: r.gap_from.is_some(),
            }
        })
        .collect();

    Ok(InstallationOut {
        id: inst.id,
        machine_name: inst.machine_name,
        created_at: inst.created_at,
        revoked_at: inst.revoked_at,
        last_seen_at: inst.last_seen_at,
        runtimes,
    })
}

pub(crate) async fn broadcast_installation(st: &AppState, installation_id: &str) {
    if let Ok(inst) = installation_out(st, installation_id).await {
        let owner = sqlx::query_scalar::<_, i64>("SELECT user_id FROM installations WHERE id = ?1")
            .bind(installation_id)
            .fetch_optional(&st.pool)
            .await
            .unwrap_or(None);
        st.mark_dirty(owner);
        st.fanout.publish(FanMsg::Installation {
            owner,
            installation: Arc::new(inst),
        });
    }
}

/// Installation list for one user (also replayed to fresh browser sockets).
/// Installations a browser socket should be replayed on connect.
pub(crate) async fn own_installations_pub(
    st: &AppState,
    user_id: i64,
) -> Result<Vec<InstallationOut>, ApiError> {
    own_installations(st, user_id).await
}

pub(crate) async fn command_out(
    st: &AppState,
    command_id: &str,
) -> Result<CommandOut, ApiError> {
    #[derive(sqlx::FromRow)]
    struct Row {
        id: String,
        session_id: String,
        kind: String,
        payload: String,
        status: String,
        position: i64,
        error: Option<String>,
        created_at: String,
        dispatched_at: Option<String>,
        completed_at: Option<String>,
    }
    let r = sqlx::query_as::<_, Row>(
        "SELECT id, session_id, kind, payload, status, position, error, created_at, dispatched_at,
                completed_at FROM commands WHERE id = ?1",
    )
    .bind(command_id)
    .fetch_optional(&st.pool)
    .await
    .map_err(sqlx_err)?
    .ok_or_else(|| ApiError::not_found("not_found"))?;
    Ok(CommandOut {
        id: r.id,
        session_id: r.session_id,
        kind: r.kind,
        payload: serde_json::from_str(&r.payload).unwrap_or(Value::Object(Default::default())),
        status: r.status,
        position: r.position,
        error: r.error,
        created_at: r.created_at,
        dispatched_at: r.dispatched_at,
        completed_at: r.completed_at,
    })
}

async fn command_by_id(st: &AppState, id: &str) -> Result<(CommandOut, i64, String), ApiError> {
    #[derive(sqlx::FromRow)]
    struct Row {
        owner: i64,
        status: String,
    }
    let c = command_out(st, id).await?;
    let owner: Option<Row> =
        sqlx::query_as("SELECT owner_user_id AS owner, status FROM commands WHERE id = ?1")
            .bind(id)
            .fetch_optional(&st.pool)
            .await
            .map_err(sqlx_err)?;
    let owner = owner.ok_or_else(|| ApiError::not_found("not_found"))?;
    Ok((c, owner.owner, owner.status))
}

// ---------------------------------------------------------------- handlers

#[derive(Deserialize)]
struct InitIn {
    username: String,
    email: String,
    password: String,
}

fn valid_username(u: &str) -> bool {
    !u.is_empty()
        && u.len() <= 64
        && u.chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-' ))
}

fn valid_password(p: &str) -> bool {
    p.len() >= 10 && p.len() <= 512
}

async fn h_init(
    State(st): State<AppState>,
    headers: HeaderMap,
    JsonLimited(body): JsonLimited<InitIn>,
) -> Result<Response, ApiError> {
    let any: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM users")
        .fetch_one(&st.pool)
        .await
        .map_err(sqlx_err)?;
    if any > 0 {
        return Err(ApiError::conflict("already_initialized"));
    }
    if !valid_username(&body.username) {
        return Err(ApiError::bad_request_msg(
            "invalid_username",
            "username must be 1-64 chars: letters, digits, . _ -",
        ));
    }
    if !valid_password(&body.password) {
        return Err(ApiError::bad_request_msg(
            "invalid_password",
            "password must be at least 10 characters",
        ));
    }
    if !valid_email(&body.email) {
        return Err(ApiError::bad_request("invalid_email"));
    }
    let hash = crate::auth::hash_password(&body.password)?;
    let user: UserRow = sqlx::query_as(
        "INSERT INTO users (username, email, password_hash, role, disabled)
         VALUES (?1, ?2, ?3, 'admin', 0)
         RETURNING id, username, email, role, disabled, created_at",
    )
    .bind(body.username.trim())
    .bind(body.email.trim())
    .bind(&hash)
    .fetch_one(&st.pool)
    .await
    .map_err(sqlx_err)?;
    let user = UserOut::from(user);
    crate::audit::record(
        &st.pool,
        Some(user.id),
        None,
        "admin",
        json!({"action": "init", "username": user.username}),
    )
    .await;
    let _ = crate::auth::client_ip(&headers, st.cfg.trust_proxy);
    Ok(json_resp(StatusCode::CREATED, &json!({ "user": user })))
}

fn valid_email(e: &str) -> bool {
    let (l, r) = match e.split_once('@') {
        Some(v) => v,
        None => return false,
    };
    !l.is_empty() && r.len() >= 3 && r.len() <= 253 && !r.starts_with('.') && !r.ends_with('.')
}

#[derive(Deserialize)]
struct LoginIn {
    identifier: String,
    password: String,
}

async fn h_login(
    State(st): State<AppState>,
    ConnectInfo(addr): ConnectInfo<std::net::SocketAddr>,
    headers: HeaderMap,
    JsonLimited(body): JsonLimited<LoginIn>,
) -> Result<Response, ApiError> {
    let ip = crate::auth::client_ip(&headers, st.cfg.trust_proxy).or_socket(addr);
    if st
        .limits
        .check(
            &ip,
            st.cfg.login_rate_limit,
            std::time::Duration::from_secs(60),
        )
        .is_err()
    {
        return Err(ApiError::TooManyRequests("rate_limited".to_string()));
    }

    #[derive(sqlx::FromRow)]
    struct Auth {
        id: i64,
        username: String,
        email: String,
        password_hash: String,
        role: String,
        disabled: i64,
        created_at: String,
    }
    let ident = body.identifier.trim();
    let row: Option<Auth> = sqlx::query_as(
        "SELECT id, username, email, password_hash, role, disabled, created_at
           FROM users WHERE username = ?1 OR email = ?1",
    )
    .bind(ident)
    .fetch_optional(&st.pool)
    .await
    .map_err(sqlx_err)?;

    let ok = match &row {
        Some(r) => crate::auth::verify_password(&body.password, &r.password_hash),
        None => {
            // Burn comparable CPU time so presence of an account is not observable.
            let _ = crate::auth::verify_password(
                &body.password,
                "$argon2id$v=19$m=19456,t=2,p=1$AAAAAAAAAAAAAAAAAAAAAA$AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
            );
            false
        }
    };
    let failed_id = row.as_ref().map(|r| r.id);
    let row = match (row, ok) {
        (Some(r), true) if r.disabled == 0 => r,
        _ => {
            crate::audit::record(
                &st.pool,
                failed_id,
                None,
                "login_failed",
                json!({"identifier_sha": crate::auth::sha256_hex(ident)[..12].to_string()}),
            )
            .await;
            return Err(ApiError::unauthorized("invalid_credentials"));
        }
    };

    let token = crate::auth::generate_session_token();
    let hash = crate::auth::sha256_hex(&token);
    let expires = ts_minus_secs(-st.cfg.web_session_ttl_secs);
    sqlx::query("INSERT INTO web_sessions (token_hash, user_id, expires_at) VALUES (?1, ?2, ?3)")
        .bind(&hash)
        .bind(row.id)
        .bind(&expires)
        .execute(&st.pool)
        .await
        .map_err(sqlx_err)?;
    crate::audit::record(
        &st.pool,
        Some(row.id),
        None,
        "login",
        json!({"username": row.username}),
    )
    .await;

    let user = UserOut {
        id: row.id,
        username: row.username,
        email: row.email,
        role: row.role,
        disabled: false,
        created_at: row.created_at,
    };
    let csrf = crate::auth::generate_session_token();
    let mut resp = json_resp(StatusCode::OK, &json!({ "user": user }));
    for c in session_cookies(&token, &csrf, st.cfg.cookie_secure, st.cfg.web_session_ttl_secs) {
        resp.headers_mut().append(header::SET_COOKIE, c);
    }
    Ok(resp)
}

async fn h_logout(State(st): State<AppState>, user: UserOut, headers: HeaderMap) -> Result<Response, ApiError> {
    let session = cookie_value(
        headers.get(header::COOKIE).and_then(|v| v.to_str().ok()).unwrap_or(""),
        SESSION_COOKIE,
    )
    .unwrap_or("");
    sqlx::query("DELETE FROM web_sessions WHERE token_hash = ?1")
        .bind(crate::auth::sha256_hex(session))
        .execute(&st.pool)
        .await
        .map_err(sqlx_err)?;
    crate::audit::record(&st.pool, Some(user.id), None, "logout", json!({})).await;
    let mut resp = StatusCode::NO_CONTENT.into_response();
    for c in logout_cookies() {
        resp.headers_mut().append(header::SET_COOKIE, c);
    }
    Ok(resp)
}

async fn h_me(State(st): State<AppState>, user: UserOut) -> Result<Response, ApiError> {
    let user = get_user(&st.pool, user.id).await?;
    Ok(json_resp(StatusCode::OK, &json!({ "user": user })))
}

// ---- users (admin) ----

async fn h_users_list(State(st): State<AppState>, user: UserOut) -> Result<Response, ApiError> {
    if !crate::auth::is_admin(&user.role) {
        return Err(ApiError::forbidden("forbidden"));
    }
    let rows = sqlx::query_as::<_, UserRow>(
        "SELECT id, username, email, role, disabled, created_at FROM users ORDER BY id",
    )
    .fetch_all(&st.pool)
    .await
    .map_err(sqlx_err)?;
    let users: Vec<UserOut> = rows.into_iter().map(UserOut::from).collect();
    Ok(json_resp(StatusCode::OK, &json!({ "users": users })))
}

#[derive(Deserialize)]
struct UserCreateIn {
    username: String,
    email: String,
    password: String,
    #[serde(default = "default_role")]
    role: String,
}

fn default_role() -> String {
    "user".to_string()
}

async fn h_users_create(
    State(st): State<AppState>,
    user: UserOut,
    JsonLimited(body): JsonLimited<UserCreateIn>,
) -> Result<Response, ApiError> {
    if !crate::auth::is_admin(&user.role) {
        return Err(ApiError::forbidden("forbidden"));
    }
    if !valid_username(&body.username) {
        return Err(ApiError::bad_request_msg(
            "invalid_username",
            "username must be 1-64 chars: letters, digits, . _ -",
        ));
    }
    if !valid_password(&body.password) {
        return Err(ApiError::bad_request_msg(
            "invalid_password",
            "password must be at least 10 characters",
        ));
    }
    if !valid_email(&body.email) {
        return Err(ApiError::bad_request("invalid_email"));
    }
    if !matches!(body.role.as_str(), "admin" | "user") {
        return Err(ApiError::bad_request("invalid_role"));
    }
    let hash = crate::auth::hash_password(&body.password)?;
    let created: UserRow = sqlx::query_as(
        "INSERT INTO users (username, email, password_hash, role) VALUES (?1, ?2, ?3, ?4)
         RETURNING id, username, email, role, disabled, created_at",
    )
    .bind(body.username.trim())
    .bind(body.email.trim())
    .bind(&hash)
    .bind(&body.role)
    .fetch_one(&st.pool)
    .await
    .map_err(sqlx_err)?;
    let created = UserOut::from(created);
    crate::audit::record(
        &st.pool,
        Some(user.id),
        None,
        "admin",
        json!({"action": "user_create", "user_id": created.id}),
    )
    .await;
    Ok(json_resp(StatusCode::CREATED, &json!({ "user": created })))
}

#[derive(Deserialize)]
struct UserPatchIn {
    #[serde(default)]
    password: Option<String>,
    #[serde(default)]
    role: Option<String>,
    #[serde(default)]
    disabled: Option<bool>,
}

async fn h_users_patch(
    State(st): State<AppState>,
    user: UserOut,
    Path(id): Path<i64>,
    JsonLimited(body): JsonLimited<UserPatchIn>,
) -> Result<Response, ApiError> {
    if !crate::auth::is_admin(&user.role) {
        return Err(ApiError::forbidden("forbidden"));
    }
    let target = get_user(&st.pool, id).await?;
    if let Some(pw) = &body.password {
        if !valid_password(pw) {
            return Err(ApiError::bad_request_msg(
                "invalid_password",
                "password must be at least 10 characters",
            ));
        }
        let hash = crate::auth::hash_password(pw)?;
        sqlx::query("UPDATE users SET password_hash = ?1 WHERE id = ?2")
            .bind(&hash)
            .bind(id)
            .execute(&st.pool)
            .await
            .map_err(sqlx_err)?;
        sqlx::query("DELETE FROM web_sessions WHERE user_id = ?1")
            .bind(id)
            .execute(&st.pool)
            .await
            .map_err(sqlx_err)?;
    }
    if let Some(role) = &body.role {
        if !matches!(role.as_str(), "admin" | "user") {
            return Err(ApiError::bad_request("invalid_role"));
        }
        if id == user.id && role != "admin" {
            return Err(ApiError::conflict("cannot_demote_self"));
        }
        sqlx::query("UPDATE users SET role = ?1 WHERE id = ?2")
            .bind(role)
            .bind(id)
            .execute(&st.pool)
            .await
            .map_err(sqlx_err)?;
    }
    if let Some(disabled) = body.disabled {
        sqlx::query("UPDATE users SET disabled = ?1 WHERE id = ?2")
            .bind(disabled as i64)
            .bind(id)
            .execute(&st.pool)
            .await
            .map_err(sqlx_err)?;
        if disabled {
            // Revoke all browser sessions of a disabled account.
            sqlx::query("DELETE FROM web_sessions WHERE user_id = ?1")
                .bind(id)
                .execute(&st.pool)
                .await
                .map_err(sqlx_err)?;
        }
    }
    crate::audit::record(
        &st.pool,
        Some(user.id),
        None,
        "admin",
        json!({"action": "user_update", "user_id": target.id}),
    )
    .await;
    let updated = get_user(&st.pool, id).await?;
    Ok(json_resp(StatusCode::OK, &json!({ "user": updated })))
}

async fn h_users_delete(
    State(st): State<AppState>,
    user: UserOut,
    Path(id): Path<i64>,
) -> Result<Response, ApiError> {
    if !crate::auth::is_admin(&user.role) {
        return Err(ApiError::forbidden("forbidden"));
    }
    if id == user.id {
        return Err(ApiError::conflict("cannot_delete_self"));
    }
    let n = sqlx::query("DELETE FROM users WHERE id = ?1")
        .bind(id)
        .execute(&st.pool)
        .await
        .map_err(sqlx_err)?
        .rows_affected();
    if n == 0 {
        return Err(ApiError::not_found("not_found"));
    }
    crate::audit::record(
        &st.pool,
        Some(user.id),
        None,
        "admin",
        json!({"action": "user_delete", "user_id": id}),
    )
    .await;
    Ok(StatusCode::NO_CONTENT.into_response())
}

// ---- tokens ----

#[derive(sqlx::FromRow)]
struct TokenRow {
    id: i64,
    installation_id: String,
    label: String,
    created_at: String,
    expires_at: Option<String>,
    last_seen_at: Option<String>,
    revoked_at: Option<String>,
}

impl From<TokenRow> for TokenRecordOut {
    fn from(r: TokenRow) -> Self {
        TokenRecordOut {
            id: r.id,
            installation_id: r.installation_id,
            label: r.label,
            created_at: r.created_at,
            expires_at: r.expires_at,
            last_seen_at: r.last_seen_at,
            revoked_at: r.revoked_at,
        }
    }
}

async fn own_tokens(st: &AppState, user_id: i64) -> Result<Vec<TokenRecordOut>, ApiError> {
    let rows = sqlx::query_as::<_, TokenRow>(
        "SELECT id, installation_id, label, created_at, expires_at, last_seen_at, revoked_at
           FROM agent_tokens WHERE user_id = ?1 ORDER BY id DESC",
    )
    .bind(user_id)
    .fetch_all(&st.pool)
    .await
    .map_err(sqlx_err)?;
    Ok(rows.into_iter().map(TokenRecordOut::from).collect())
}

async fn h_tokens_list(State(st): State<AppState>, user: UserOut) -> Result<Response, ApiError> {
    Ok(json_resp(
        StatusCode::OK,
        &json!({ "tokens": own_tokens(&st, user.id).await? }),
    ))
}

#[derive(Deserialize)]
struct TokenCreateIn {
    #[serde(default)]
    label: String,
}

async fn h_tokens_create(
    State(st): State<AppState>,
    user: UserOut,
    JsonLimited(body): JsonLimited<TokenCreateIn>,
) -> Result<Response, ApiError> {
    let label: String = body.label.chars().take(120).collect();
    let installation_id = new_id("inst_");
    sqlx::query("INSERT INTO installations (id, user_id) VALUES (?1, ?2)")
        .bind(&installation_id)
        .bind(user.id)
        .execute(&st.pool)
        .await
        .map_err(sqlx_err)?;

    let token = crate::auth::generate_agent_token();
    let hash = crate::auth::sha256_hex(&token);
    let row: TokenRow = sqlx::query_as(
        "INSERT INTO agent_tokens (installation_id, user_id, label, token_hash)
         VALUES (?1, ?2, ?3, ?4)
         RETURNING id, installation_id, label, created_at, expires_at, last_seen_at, revoked_at",
    )
    .bind(&installation_id)
    .bind(user.id)
    .bind(&label)
    .bind(&hash)
    .fetch_one(&st.pool)
    .await
    .map_err(sqlx_err)?;
    crate::audit::record(
        &st.pool,
        Some(user.id),
        Some(&installation_id),
        "token_issue",
        json!({"label": label, "token_id": row.id}),
    )
    .await;
    st.mark_dirty(Some(user.id));
    Ok(json_resp(
        StatusCode::CREATED,
        &json!({ "record": TokenRecordOut::from(row), "token": token }),
    ))
}

async fn h_token_revoke(
    State(st): State<AppState>,
    user: UserOut,
    Path(id): Path<i64>,
) -> Result<Response, ApiError> {
    #[derive(sqlx::FromRow)]
    struct Own {
        installation_id: String,
        user_id: i64,
    }
    let own: Option<Own> = sqlx::query_as(
        "SELECT installation_id, user_id FROM agent_tokens WHERE id = ?1",
    )
    .bind(id)
    .fetch_optional(&st.pool)
    .await
    .map_err(sqlx_err)?;
    let own = own.ok_or_else(|| ApiError::not_found("not_found"))?;
    if own.user_id != user.id {
        return Err(ApiError::not_found("not_found"));
    }
    sqlx::query("UPDATE agent_tokens SET revoked_at = ?1 WHERE id = ?2")
        .bind(now_ts())
        .bind(id)
        .execute(&st.pool)
        .await
        .map_err(sqlx_err)?;
    let live = st.agents.close_installation(&own.installation_id);
    crate::audit::record(
        &st.pool,
        Some(user.id),
        Some(&own.installation_id),
        "token_revoke",
        json!({"token_id": id, "sockets_closed": live}),
    )
    .await;
    broadcast_installation(&st, &own.installation_id).await;
    let record = own_tokens(&st, user.id)
        .await?
        .into_iter()
        .find(|t| t.id == id)
        .ok_or_else(|| ApiError::not_found("not_found"))?;
    Ok(json_resp(StatusCode::OK, &json!({ "record": record })))
}

// ---- installations ----

async fn own_installations(st: &AppState, user_id: i64) -> Result<Vec<InstallationOut>, ApiError> {
    let ids: Vec<String> = sqlx::query_scalar("SELECT id FROM installations WHERE user_id = ?1 ORDER BY id")
        .bind(user_id)
        .fetch_all(&st.pool)
        .await
        .map_err(sqlx_err)?;
    let mut out = Vec::with_capacity(ids.len());
    for id in ids {
        out.push(installation_out(st, &id).await?);
    }
    Ok(out)
}

async fn h_installations(State(st): State<AppState>, user: UserOut) -> Result<Response, ApiError> {
    Ok(json_resp(
        StatusCode::OK,
        &json!({ "installations": own_installations(&st, user.id).await? }),
    ))
}

async fn h_installation_revoke(
    State(st): State<AppState>,
    user: UserOut,
    Path(id): Path<String>,
) -> Result<Response, ApiError> {
    let owner: Option<i64> = sqlx::query_scalar("SELECT user_id FROM installations WHERE id = ?1")
        .bind(&id)
        .fetch_optional(&st.pool)
        .await
        .map_err(sqlx_err)?;
    match owner {
        Some(o) if o == user.id => {}
        _ => return Err(ApiError::not_found("not_found")),
    }
    let now = now_ts();
    sqlx::query("UPDATE agent_tokens SET revoked_at = ?1 WHERE installation_id = ?2 AND revoked_at IS NULL")
        .bind(&now)
        .bind(&id)
        .execute(&st.pool)
        .await
        .map_err(sqlx_err)?;
    sqlx::query("UPDATE installations SET revoked_at = ?1 WHERE id = ?2")
        .bind(&now)
        .bind(&id)
        .execute(&st.pool)
        .await
        .map_err(sqlx_err)?;
    let closed = st.agents.close_installation(&id);
    crate::audit::record(
        &st.pool,
        Some(user.id),
        Some(&id),
        "token_revoke",
        json!({"action": "installation_revoke", "sockets_closed": closed}),
    )
    .await;
    // Detach its runtimes' active sessions so they read as offline.
    let rts: Vec<String> = sqlx::query_scalar("SELECT runtime_id FROM runtimes WHERE installation_id = ?1")
        .bind(&id)
        .fetch_all(&st.pool)
        .await
        .map_err(sqlx_err)?;
    for rt in rts {
        st.agents.clear_active_for_runtime(&rt);
    }
    sqlx::query("UPDATE sessions SET active_runtime_id = NULL, updated_at = ?1 WHERE installation_id = ?2")
        .bind(now_ts())
        .bind(&id)
        .execute(&st.pool)
        .await
        .map_err(sqlx_err)?;
    broadcast_installation(&st, &id).await;
    Ok(json_resp(
        StatusCode::OK,
        &json!({ "installations": own_installations(&st, user.id).await? }),
    ))
}

// ---- sessions ----

#[derive(Deserialize)]
struct SessionsQuery {
    #[serde(default)]
    include_archived: Option<String>,
}

fn truthy(v: &Option<String>) -> bool {
    matches!(v.as_deref(), Some("1") | Some("true") | Some("yes"))
}

async fn h_sessions(
    State(st): State<AppState>,
    user: UserOut,
    Query(q): Query<SessionsQuery>,
) -> Result<Response, ApiError> {
    let all = truthy(&q.include_archived);
    let sql = "SELECT id FROM sessions WHERE owner_user_id = ?1
               ORDER BY updated_at DESC, id DESC LIMIT 500";
    let ids: Vec<String> = sqlx::query_scalar(sql)
        .bind(user.id)
        .fetch_all(&st.pool)
        .await
        .map_err(sqlx_err)?;
    let mut sessions = Vec::with_capacity(ids.len());
    for id in ids {
        let s = session_summary(&st, &id).await?;
        if !all && s.archived {
            continue;
        }
        sessions.push(s);
    }
    Ok(json_resp(StatusCode::OK, &json!({ "sessions": sessions })))
}

async fn h_session_get(
    State(st): State<AppState>,
    user: UserOut,
    Path(id): Path<String>,
) -> Result<Response, ApiError> {
    session_authorized(&st, &user, &id).await?;
    let s = session_summary(&st, &id).await?;
    Ok(json_resp(StatusCode::OK, &json!({ "session": s })))
}

#[derive(Deserialize)]
struct EventsQuery {
    #[serde(default)]
    limit: Option<i64>,
    #[serde(default)]
    before: Option<i64>,
}

async fn load_events(
    st: &AppState,
    session_id: &str,
    q: &EventsQuery,
) -> Result<(Vec<EventOut>, bool), ApiError> {
    let limit = q.limit.unwrap_or(200).clamp(1, 500);
    #[derive(sqlx::FromRow)]
    struct Row {
        id: i64,
        session_id: String,
        sequence: i64,
        kind: String,
        class: String,
        payload: String,
        created_at: String,
    }

    // Window over CONTENT rows (canonical + presence), never raw rows: a busy
    // session can hold thousands of streaming deltas per message, and paging
    // through those buries the transcript (last 200 rows = one turn's deltas).
    // Completed turns carry full text in message.end/tool.end; deltas only add
    // value for the in-progress tail, which is appended verbatim (bounded).
    let mut content_ids: Vec<i64> = sqlx::query_scalar(
        "SELECT id FROM session_events
          WHERE session_id = ?1 AND (?2 IS NULL OR id < ?2) AND superseded = 0
            AND class <> 'intermediate'
          ORDER BY id DESC LIMIT ?3",
    )
    .bind(session_id)
    .bind(q.before)
    .bind(limit + 1)
    .fetch_all(&st.pool)
    .await
    .map_err(sqlx_err)?;
    let has_more = content_ids.len() as i64 > limit;
    content_ids.truncate(limit as usize);

    let mut ids = content_ids.clone();
    if let Some(&newest) = content_ids.first() {
        let mut tail: Vec<i64> = sqlx::query_scalar(
            "SELECT id FROM session_events
              WHERE session_id = ?1 AND id > ?2 AND (?3 IS NULL OR id < ?3)
                AND class = 'intermediate' AND superseded = 0
              ORDER BY id DESC LIMIT 600",
        )
        .bind(session_id)
        .bind(newest)
        .bind(q.before)
        .fetch_all(&st.pool)
        .await
        .map_err(sqlx_err)?;
        ids.append(&mut tail);
    }
    ids.sort_unstable();
    ids.dedup();
    if ids.is_empty() {
        return Ok((Vec::new(), false));
    }

    let placeholders = ids.iter().map(|_| "?").collect::<Vec<_>>().join(",");
    let sql = format!(
        "SELECT id, session_id, sequence, kind, class, payload, created_at FROM session_events
          WHERE id IN ({placeholders}) ORDER BY id ASC"
    );
    let mut query = sqlx::query_as::<_, Row>(&sql);
    for id in &ids {
        query = query.bind(id);
    }
    let rows: Vec<Row> = query.fetch_all(&st.pool).await.map_err(sqlx_err)?;

    let out = rows
        .into_iter()
        .map(|r| EventOut {
            id: r.id,
            session_id: r.session_id,
            sequence: r.sequence,
            kind: r.kind,
            class: r.class,
            payload: serde_json::from_str(&r.payload).unwrap_or(Value::Null),
            created_at: r.created_at,
            batch: None,
        })
        .collect();
    Ok((out, has_more))
}

async fn h_session_events(
    State(st): State<AppState>,
    user: UserOut,
    Path(id): Path<String>,
    Query(q): Query<EventsQuery>,
) -> Result<Response, ApiError> {
    session_authorized(&st, &user, &id).await?;
    let (mut events, has_more) = load_events(&st, &id, &q).await?;
    // Gauge replay: the newest queue digest the hub ever saw, re-presented to
    // every cold reader while the session is busy. The transcript reducer
    // keeps agent.queue as a single in-place item, so appending is safe on
    // any page. See migration 008.
    let gauge: Option<(String, i64)> = sqlx::query_as(
        "SELECT queue_json, queue_stamp FROM sessions
          WHERE id = ?1 AND busy = 1 AND queue_json IS NOT NULL",
    )
    .bind(&id)
    .fetch_optional(&st.pool)
    .await
    .map_err(sqlx_err)?;
    if let Some((qj, stamp)) = gauge {
        if let Ok(v) = serde_json::from_str::<Value>(&qj) {
            if v.get("digest").filter(|d| !d.is_null()).is_some() {
                let ts = (time::OffsetDateTime::UNIX_EPOCH + time::Duration::milliseconds(stamp))
                    .format(&time::format_description::well_known::Rfc3339)
                    .unwrap_or_default();
                // bug81: the replay row must not carry i64::MAX - readers
                // derive snapshot rules from row ids and the synthetic MAX
                // poisoned the live trim. A negative id can never alias a
                // stored row and can never look like a ceiling.
                events.push(crate::model::EventOut {
                    id: -(stamp % 1_000_000_000) - 1,
                    session_id: id.clone(),
                    sequence: -(stamp % 1_000_000_000) - 1,
                    kind: "agent.queue".into(),
                    class: "intermediate".into(),
                    payload: v,
                    created_at: ts,
                    batch: None,
                });
            }
        }
    }
    Ok(json_resp(
        StatusCode::OK,
        &json!({ "events": events, "has_more": has_more }),
    ))
}

#[derive(Deserialize)]
struct SearchQuery {
    #[serde(default)]
    q: String,
    #[serde(default)]
    limit: Option<i64>,
}

/// Trigram search over a session's indexed transcript. Results carry the
/// session_events rowid so the browser can jump there with the normal
/// `?before=` paging.
async fn h_session_search(
    State(st): State<AppState>,
    user: UserOut,
    Path(id): Path<String>,
    Query(q): Query<SearchQuery>,
) -> Result<Response, ApiError> {
    session_authorized(&st, &user, &id).await?;
    let term = q.q.trim().to_string();
    // the trigram tokenizer needs >= 3 characters; shorter queries are
    // answered empty rather than round-tripping a guaranteed miss
    if term.chars().count() < 3 {
        return Ok(json_resp(StatusCode::OK, &json!({ "results": [] })));
    }
    // quote the term: a search box is a text box, not FTS query syntax
    let phrase = format!("\"{}\"", term.replace('"', "\"\""));
    let limit = q.limit.unwrap_or(30).clamp(1, 100);
    let rows: Vec<(i64, String, String, String)> = match sqlx::query_as(
        "SELECT rowid, kind, created_at,
                snippet(events_fts, 3, char(1), char(1), ' ... ', 16)
         FROM events_fts
         WHERE session_id = ?1 AND events_fts MATCH ?2
         ORDER BY rank
         LIMIT ?3",
    )
    .bind(&id)
    .bind(&phrase)
    .bind(limit)
    .fetch_all(&st.pool)
    .await
    {
        Ok(r) => r,
        // malformed MATCH input is a user problem, not a 500
        Err(_) => return Ok(json_resp(StatusCode::OK, &json!({ "results": [] }))),
    };
    let results: Vec<Value> = rows
        .into_iter()
        .map(|(event_id, kind, created_at, snippet)| {
            json!({ "event_id": event_id, "kind": kind, "created_at": created_at, "snippet": snippet })
        })
        .collect();
    Ok(json_resp(StatusCode::OK, &json!({ "results": results })))
}

#[derive(Deserialize)]
struct ArchiveIn {
    archived: bool,
}

async fn h_session_archive(
    State(st): State<AppState>,
    user: UserOut,
    Path(id): Path<String>,
    JsonLimited(body): JsonLimited<ArchiveIn>,
) -> Result<Response, ApiError> {
    session_authorized(&st, &user, &id).await?;
    sqlx::query("UPDATE sessions SET archived = ?1, updated_at = ?2 WHERE id = ?3")
        .bind(body.archived as i64)
        .bind(now_ts())
        .bind(&id)
        .execute(&st.pool)
        .await
        .map_err(sqlx_err)?;
    if body.archived {
        // Archived sessions must not receive commands.
        sqlx::query("UPDATE commands SET status = 'cancelled' WHERE session_id = ?1 AND status = 'pending'")
            .bind(&id)
            .execute(&st.pool)
            .await
            .map_err(sqlx_err)?;
    }
    broadcast_session(&st, &id).await;
    let s = session_summary(&st, &id).await?;
    Ok(json_resp(StatusCode::OK, &json!({ "session": s })))
}

/// Ask the live agent to resend a full snapshot of this session. Works only
/// while the session is the open one on a connected runtime: the extension
/// can snapshot the session pi currently holds, nothing else.
async fn h_session_resync(
    State(st): State<AppState>,
    user: UserOut,
    Path(id): Path<String>,
) -> Result<Response, ApiError> {
    session_authorized(&st, &user, &id).await?;
    let row = session_row(&st.pool, &id).await?;
    let runtime_id = row
        .active_runtime_id
        .clone()
        .ok_or_else(|| ApiError::conflict("session_not_live"))?;
    let key = RtKey {
        installation_id: row.installation_id.clone(),
        runtime_id,
    };
    let handle = st
        .agents
        .get(&key)
        .ok_or_else(|| ApiError::conflict("agent_offline"))?;
    match st.agents.active_native(&key) {
        Some(n) if n == row.native_id => {}
        Some(_) => return Err(ApiError::conflict("another_session_open")),
        None => return Err(ApiError::conflict("no_open_session")),
    }
    // Chain sessions: resync is an explicit ref reset + renegotiation, not a
    // snapshot request. Rows are superseded (never deleted); the client is
    // the source of truth and re-pushes the whole branch from base=null.
    let chain_mode: i64 = sqlx::query_scalar("SELECT chain_mode FROM sessions WHERE id = ?1")
        .bind(&id)
        .fetch_one(&st.pool)
        .await
        .unwrap_or(0);
    if chain_mode == 1 {
        crate::chain::reset_chain(&st, &id)
            .await
            .map_err(sqlx_err)?;
        handle
            .sender
            .send(json!({
                "v": 1,
                "type": "chain.check",
                "native_id": row.native_id,
                "server_tip": null,
                "force": true,
            }))
            .map_err(|_| ApiError::conflict("agent_offline"))?;
        crate::http::broadcast_session(&st, &id).await;
        return Ok(json_resp(StatusCode::ACCEPTED, &json!({ "ok": true, "mode": "chain" })));
    }
    handle
        .sender
        .send(json!({ "v": 1, "type": "snapshot.request", "reason": "resync" }))
        .map_err(|_| ApiError::conflict("agent_offline"))?;
    Ok(json_resp(StatusCode::ACCEPTED, &json!({ "ok": true })))
}

// ---- commands ----

async fn session_commands(st: &AppState, session_id: &str) -> Result<Vec<CommandOut>, ApiError> {
    #[derive(sqlx::FromRow)]
    struct Row {
        id: String,
        session_id: String,
        kind: String,
        payload: String,
        status: String,
        position: i64,
        error: Option<String>,
        created_at: String,
        dispatched_at: Option<String>,
        completed_at: Option<String>,
    }
    let rows = sqlx::query_as::<_, Row>(
        "SELECT id, session_id, kind, payload, status, position, error, created_at, dispatched_at,
                completed_at FROM commands WHERE session_id = ?1 ORDER BY id DESC",
    )
    .bind(session_id)
    .fetch_all(&st.pool)
    .await
    .map_err(sqlx_err)?;
    Ok(rows
        .into_iter()
        .map(|r| CommandOut {
            id: r.id,
            session_id: r.session_id,
            kind: r.kind,
            payload: serde_json::from_str(&r.payload).unwrap_or(Value::Object(Default::default())),
            status: r.status,
            position: r.position,
            error: r.error,
            created_at: r.created_at,
            dispatched_at: r.dispatched_at,
            completed_at: r.completed_at,
        })
        .collect())
}

async fn h_session_commands(
    State(st): State<AppState>,
    user: UserOut,
    Path(id): Path<String>,
) -> Result<Response, ApiError> {
    session_authorized(&st, &user, &id).await?;
    Ok(json_resp(
        StatusCode::OK,
        &json!({ "commands": session_commands(&st, &id).await? }),
    ))
}

#[derive(Deserialize)]
struct CommandCreateIn {
    kind: String,
    #[serde(default)]
    payload: Option<Value>,
    #[serde(default)]
    idempotency_key: Option<String>,
}

fn payload_ok(kind: &str, payload: &Value) -> bool {
    let obj = match payload.as_object() {
        Some(o) => o,
        None => return false,
    };
    let str_field = |k: &str| obj.get(k).map(|v| v.is_string()).unwrap_or(false);
    match kind {
        "prompt" => str_field("text") && obj.get("text").and_then(|v| v.as_str()).map(|t| !t.is_empty()).unwrap_or(false),
        "switch_session" => str_field("native_id"),
        "set_model" => str_field("model_id"),
        "set_thinking" => str_field("level"),
        _ => true,
    }
}

async fn h_command_create(
    State(st): State<AppState>,
    user: UserOut,
    Path(id): Path<String>,
    body: Result<JsonLimited<CommandCreateIn>, crate::error::ApiError>,
) -> Result<Response, ApiError> {
    // Validation order matters: a structurally broken body and an unknown kind are
    // both 400, but a known kind with invalid payload fields reports `bad_payload`.
    let JsonLimited(body) = body?;
    let row = session_authorized(&st, &user, &id).await?;
    // A subagent session is driven by its parent agent, not by browsers:
    // prompting or re-shaping it mid-run corrupts the parent's bookkeeping
    // (and users hit it by accident). Interrupt stays allowed - stopping a
    // runaway child is legitimate.
    if row.parent_session_id.is_some()
        && matches!(body.kind.as_str(), "prompt" | "compact" | "set_thinking")
    {
        return Err(ApiError::conflict("subagent_is_parent_driven"));
    }
    if !COMMAND_KINDS.contains(&body.kind.as_str()) {
        return Err(ApiError::bad_request("unknown_kind"));
    }
    let payload = body.payload.clone().unwrap_or_else(|| json!({}));
    if !payload_ok(&body.kind, &payload) {
        return Err(ApiError::bad_request("bad_payload"));
    }
    let key = body
        .idempotency_key
        .as_deref()
        .map(|k| k.trim().to_string())
        .filter(|k| !k.is_empty());

    // Idempotent replay returns the existing command unchanged.
    if let Some(k) = &key {
        #[derive(sqlx::FromRow)]
        struct Ex {
            id: String,
            kind: String,
            payload: String,
            status: String,
            position: i64,
            error: Option<String>,
            created_at: String,
            dispatched_at: Option<String>,
            completed_at: Option<String>,
        }
        if let Some(e) = sqlx::query_as::<_, Ex>(
            "SELECT id, kind, payload, status, position, error, created_at, dispatched_at, completed_at
               FROM commands WHERE session_id = ?1 AND idempotency_key = ?2",
        )
        .bind(&id)
        .bind(k)
        .fetch_optional(&st.pool)
        .await
        .map_err(sqlx_err)?
        {
            let cmd = CommandOut {
                id: e.id,
                session_id: id,
                kind: e.kind,
                payload: serde_json::from_str(&e.payload).unwrap_or(Value::Null),
                status: e.status,
                position: e.position,
                error: e.error,
                created_at: e.created_at,
                dispatched_at: e.dispatched_at,
                completed_at: e.completed_at,
            };
            return Ok(json_resp(StatusCode::CREATED, &json!({ "command": cmd })));
        }
    }

    // Capability check against the runtime the session is active on.
    let key_rt = RtKey {
        installation_id: row.installation_id.clone(),
        runtime_id: row.active_runtime_id.clone().unwrap_or_default(),
    };
    let handle = if row.active_runtime_id.is_some() {
        st.agents.get(&key_rt)
    } else {
        None
    };
    if let Some(h) = &handle {
        if let Some(req) = required_capability(&body.kind) {
            if !h.capabilities.iter().any(|c| c == req) {
                return Err(ApiError::conflict("capability_unsupported"));
            }
        }
    } else if matches!(body.kind.as_str(), "switch_session" | "new_session") {
        // Valid only while a runtime is connected.
        return Err(ApiError::conflict("capability_unsupported"));
    }

    let cid = new_id("cmd_");
    let pos = crate::dispatch::next_position(&st.pool, &id)
        .await
        .map_err(sqlx_err)?;
    let ins = sqlx::query(
        "INSERT INTO commands (id, session_id, owner_user_id, installation_id, target_native_session_id,
                               kind, payload, status, position, idempotency_key)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, 'pending', ?8, ?9)",
    )
    .bind(&cid)
    .bind(&id)
    .bind(user.id)
    .bind(&row.installation_id)
    .bind(&row.native_id)
    .bind(&body.kind)
    .bind(payload.to_string())
    .bind(pos)
    .bind(&key)
    .execute(&st.pool)
    .await;
    if let Err(e) = ins {
        // Lost an idempotency race: return the winning command.
        if matches!(&e, sqlx::Error::Database(d) if d.is_unique_violation()) {
            if let Some(k) = &key {
                if let Some(winner) = sqlx::query_scalar::<_, String>(
                    "SELECT id FROM commands WHERE session_id = ?1 AND idempotency_key = ?2",
                )
                .bind(&id)
                .bind(k)
                .fetch_optional(&st.pool)
                .await
                .map_err(sqlx_err)?
                {
                    let cmd = command_out(&st, &winner).await?;
                    return Ok(json_resp(StatusCode::CREATED, &json!({ "command": cmd })));
                }
            }
        }
        return Err(sqlx_err(e));
    }
    crate::audit::record(
        &st.pool,
        Some(user.id),
        Some(&row.installation_id),
        "command",
        json!({"command_id": cid, "kind": body.kind, "session_id": id,
               "payload_bytes": payload.to_string().len()}),
    )
    .await;
    let cmd = command_out(&st, &cid).await?;
    broadcast_session(&st, &id).await;
    let _ = st.queue_tx.send(id);
    Ok(json_resp(StatusCode::CREATED, &json!({ "command": cmd })))
}

/// Cancel is allowed while pending, and while dispatched as long as the runtime
/// has not reported any execution status for the command.
async fn cancellable(st: &AppState, cid: &str, status: &str) -> bool {
    if status == "pending" {
        return true;
    }
    if status != "dispatched" {
        return false;
    }
    !st
        .agents
        .status_seen
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .contains(cid)
}

async fn h_command_cancel(
    State(st): State<AppState>,
    user: UserOut,
    Path(cid): Path<String>,
) -> Result<Response, ApiError> {
    let (cmd, owner, status) = command_by_id(&st, &cid).await?;
    if owner != user.id {
        return Err(ApiError::not_found("not_found"));
    }
    if !cancellable(&st, &cid, &status).await {
        return Err(ApiError::conflict("not_cancellable"));
    }
    sqlx::query("UPDATE commands SET status = 'cancelled', completed_at = ?1 WHERE id = ?2")
        .bind(now_ts())
        .bind(&cid)
        .execute(&st.pool)
        .await
        .map_err(sqlx_err)?;
    st.agents
        .in_flight
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .remove(&cid);
    crate::audit::record(
        &st.pool,
        Some(user.id),
        None,
        "command",
        json!({"command_id": cid, "action": "cancel"}),
    )
    .await;
    let updated = command_out(&st, &cid).await?;
    st.fanout.publish(FanMsg::Command {
        owner: Some(owner),
        command: Arc::new(updated.clone()),
        session: session_summary(&st, &cmd.session_id).await.ok(),
    });
    broadcast_session(&st, &cmd.session_id).await;
    let _ = st.queue_tx.send(cmd.session_id.clone());
    Ok(json_resp(StatusCode::OK, &json!({ "command": updated })))
}

#[derive(Deserialize)]
struct MoveIn {
    position: i64,
}

async fn h_command_move(
    State(st): State<AppState>,
    user: UserOut,
    Path(cid): Path<String>,
    JsonLimited(body): JsonLimited<MoveIn>,
) -> Result<Response, ApiError> {
    let (cmd, owner, status) = command_by_id(&st, &cid).await?;
    if owner != user.id {
        return Err(ApiError::not_found("not_found"));
    }
    if status != "pending" {
        return Err(ApiError::conflict("not_pending"));
    }
    crate::dispatch::move_pending(&st.pool, &cid, body.position.max(0))
        .await
        .map_err(sqlx_err)?;
    let updated = command_out(&st, &cid).await?;
    st.fanout.publish(FanMsg::Command {
        owner: Some(owner),
        command: Arc::new(updated.clone()),
        session: session_summary(&st, &cmd.session_id).await.ok(),
    });
    Ok(json_resp(StatusCode::OK, &json!({ "command": updated })))
}

// ---- infra ----

async fn h_healthz() -> &'static str {
    "ok"
}

async fn h_readyz(State(st): State<AppState>) -> Response {
    match sqlx::query_scalar::<_, i64>("SELECT 1").fetch_one(&st.pool).await {
        Ok(_) => StatusCode::OK.into_response(),
        Err(_) => (
            StatusCode::SERVICE_UNAVAILABLE,
            axum::Json(json!({"error":{"code":"not_ready","message":"database unavailable"}})),
        )
            .into_response(),
    }
}

async fn h_version(State(st): State<AppState>) -> Response {
    let any: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM users")
        .fetch_one(&st.pool)
        .await
        .unwrap_or(-1);
    json_resp(
        StatusCode::OK,
        &json!({ "version": crate::config::VERSION, "initialized": any > 0 }),
    )
}

/// Content of `GET /api/v1/install.sh`: explicit env override, then the repo
/// installer, then a small placeholder.
pub(crate) async fn install_script_body(cfg: &crate::config::Config) -> Vec<u8> {
    for path in cfg.install_script_candidates() {
        if let Ok(bytes) = tokio::fs::read(&path).await {
            return bytes;
        }
    }
    b"#!/bin/sh\n# pi-hub installer placeholder\nset -eu\necho 'pi-hub installer is not bundled with this build' >&2\nexit 1\n".to_vec()
}

async fn h_install_sh(State(st): State<AppState>) -> Response {
    Response::builder()
        .status(StatusCode::OK)
        .header(header::CONTENT_TYPE, "text/x-sh; charset=utf-8")
        .header(header::CACHE_CONTROL, "no-store")
        .body(Body::from(install_script_body(&st.cfg).await))
        .unwrap()
}

async fn h_ext_src(axum::extract::Path(name): axum::extract::Path<String>) -> Response {
    // Plain filenames only ("index.ts"); no nested paths, dotfiles other than
    // the declared .d.ts, or traversal shapes.
    let ok = name.ends_with(".ts")
        && !name.contains('/')
        && !name.contains('\\')
        && !name.contains("..")
        && name
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_' || c == '.');
    if !ok {
        return ApiError::not_found("not_found").into_response();
    }
    match ExtSrc::get(&name) {
        Some(f) => Response::builder()
            .status(StatusCode::OK)
            .header(header::CONTENT_TYPE, "text/javascript; charset=utf-8")
            .header(header::CACHE_CONTROL, "no-store")
            .body(Body::from(f.data.into_owned()))
            .unwrap(),
        None => ApiError::not_found("not_found").into_response(),
    }
}

/// Source of truth for which extension files to install. rust-embed enumerates
/// the baked `extension/src`, so a new module is served and listed automatically
/// — the installer no longer needs a hardcoded list that silently rots.
async fn h_ext_manifest() -> Response {
    let mut files: Vec<String> = ExtSrc::iter()
        .filter(|f| f.ends_with(".ts"))
        .map(|f| f.to_string())
        .collect();
    files.sort();
    // The served bundle's content hash IS its version: no manual bumping, and
    // the extension can digest its own files the same way to detect drift and
    // self-update (docs/internal-contract.md, "Extension self-update").
    Response::builder()
        .status(StatusCode::OK)
        .header(header::CONTENT_TYPE, "application/json")
        .header(header::CACHE_CONTROL, "no-store")
        .header("x-ext-version", ext_bundle_version())
        .body(Body::from(json!({ "files": files }).to_string()))
        .unwrap()
}

/// sha256 over the sorted `name\0content` of every embedded .ts source,
/// first 12 hex chars. Deterministic across builds for identical sources.
pub(crate) fn ext_bundle_version() -> &'static str {
    use sha2::{Digest as _, Sha256};
    static V: std::sync::OnceLock<String> = std::sync::OnceLock::new();
    V.get_or_init(|| {
        let mut names: Vec<String> = ExtSrc::iter().filter(|f| f.ends_with(".ts")).map(String::from).collect();
        names.sort_unstable();
        let mut h = Sha256::new();
        for n in &names {
            if let Some(f) = ExtSrc::get(n.as_str()) {
                h.update(n.as_bytes());
                h.update([0u8]);
                h.update(f.data.as_ref());
            }
        }
        h.finalize().iter().take(6).map(|b| format!("{b:02x}")).collect()
    })
}

// ---- SPA ----

fn serve_embedded(path: &str) -> Option<Response> {
    // rust-embed bakes web/dist in at compile time, so index.html always exists.
    let (asset, served) = match Embedded::get(path) {
        Some(f) => (f, path),
        None => (Embedded::get("index.html")?, "index.html"),
    };
    let mime = mime_guess(served);
    Some(
        Response::builder()
            .status(StatusCode::OK)
            .header(header::CONTENT_TYPE, mime)
            .header(header::CACHE_CONTROL, cache_ctrl(served))
            .body(Body::from(asset.data.into_owned()))
            .unwrap(),
    )
}

fn mime_guess(path: &str) -> &'static str {
    match path.rsplit('.').next().unwrap_or("") {
        "html" => "text/html; charset=utf-8",
        "js" => "text/javascript; charset=utf-8",
        "css" => "text/css; charset=utf-8",
        "json" => "application/json",
        "svg" => "image/svg+xml",
        "png" => "image/png",
        "ico" => "image/x-icon",
        "wasm" => "application/wasm",
        _ => "application/octet-stream",
    }
}

fn st_web_dist() -> Option<String> {
    std::env::var("PI_HUB_WEB_DIST").ok().filter(|d| !d.is_empty())
}

async fn spa(uri: axum::http::Uri, method: axum::http::Method) -> Response {
    // Unknown API/WS paths must 404 as JSON. Serving index.html with status 200
    // for them hides client routing bugs (a POST to a mistyped endpoint looks
    // like success to the browser).
    let p = uri.path();
    if p.starts_with("/api/") || p.starts_with("/ws/") || !matches!(method, axum::http::Method::GET | axum::http::Method::HEAD) {
        return ApiError::not_found("not_found").into_response();
    }
    let path = p.trim_start_matches('/');
    let path = if path.is_empty() { "index.html" } else { path };
    // The on-disk dev override joins the raw URL path: never let it escape
    // its root (axum does not normalize ../ segments; --path-as-is reaches
    // here intact).
    if path.split('/').any(|seg| seg == "..") {
        return Response::builder()
            .status(StatusCode::NOT_FOUND)
            .body(Body::from("not found"))
            .unwrap();
    }
    // Dev override: serve from an on-disk build directory instead of embed.
    if let Some(dir) = st_web_dist() {
        if let Ok(bytes) = tokio::fs::read(std::path::Path::new(&dir).join(path)).await {
            return Response::builder()
                .status(StatusCode::OK)
                .header(header::CONTENT_TYPE, mime_guess(path))
                .header(header::CACHE_CONTROL, cache_ctrl(path))
                .body(Body::from(bytes))
                .unwrap();
        }
        match tokio::fs::read(std::path::Path::new(&dir).join("index.html")).await {
            Ok(bytes) => return html(bytes),
            // No embedded fallback in debug builds either: say so loudly.
            Err(_) => return ApiError::Other("web_dist_missing".into()).into_response(),
        }
    }
    serve_embedded(path).unwrap_or_else(|| ApiError::Other("web_dist_missing".into()).into_response())
}

fn html(bytes: Vec<u8>) -> Response {
    Response::builder()
        .status(StatusCode::OK)
        .header(header::CONTENT_TYPE, "text/html; charset=utf-8")
        .header(header::CACHE_CONTROL, "no-cache")
        .body(Body::from(bytes))
        .unwrap()
}

/// vite content-hashes everything under assets/, so those are immutable; the
/// shell (index.html / SPA fallback) must revalidate or phones keep serving
/// stale apps from cache after a deploy.
fn cache_ctrl(path: &str) -> &'static str {
    if path.starts_with("assets/") {
        "public, max-age=31536000, immutable"
    } else {
        "no-cache"
    }
}

#[cfg(test)]
mod spa_fallback_tests {
    use super::*;
    use axum::http::{Method, Request};
    use tower::ServiceExt; // for oneshot

    async fn call(method: Method, uri: &str) -> Response {
        Router::new()
            .fallback(spa)
            .oneshot(Request::builder().method(method).uri(uri).body(Body::empty()).unwrap())
            .await
            .unwrap()
    }

    async fn ext_call(uri: &str) -> Response {
        Router::new()
            .route("/ext/src/{name}", get(h_ext_src))
            .route("/ext/manifest", get(h_ext_manifest))
            .oneshot(Request::builder().method(Method::GET).uri(uri).body(Body::empty()).unwrap())
            .await
            .unwrap()
    }

    #[tokio::test]
    async fn ext_source_is_served() {
        let res = ext_call("http://x/ext/src/index.ts").await;
        assert_eq!(res.status(), StatusCode::OK);
    }

    #[tokio::test]
    async fn ext_manifest_lists_embedded_modules() {
        // regression: installer shipped without chain.ts -> pi failed to load
        let res = ext_call("http://x/ext/manifest").await;
        assert_eq!(res.status(), StatusCode::OK);
        let body = axum::body::to_bytes(res.into_body(), 65536).await.unwrap();
        let v: serde_json::Value = serde_json::from_slice(&body).unwrap();
        let files: Vec<&str> = v["files"].as_array().unwrap().iter().map(|f| f.as_str().unwrap()).collect();
        assert!(files.contains(&"chain.ts"), "manifest missing chain.ts: {files:?}");
        assert!(files.contains(&"index.ts"));
    }

    #[tokio::test]
    async fn ext_unknown_file_is_404() {
        let res = ext_call("http://x/ext/src/nope.ts").await;
        assert_eq!(res.status(), StatusCode::NOT_FOUND);
    }

    #[tokio::test]
    async fn ext_traversal_is_404() {
        let res = ext_call("http://x/ext/src/..%2Fmain.rs").await;
        assert_ne!(res.status(), StatusCode::OK);
    }

    // A double-prefixed client path used to return index.html with status 200,
    // which the web client read as a successful login. It must 404 instead.
    #[tokio::test]
    async fn unknown_api_path_is_json_404_not_spa_html() {
        let res = call(
            Method::POST,
            "http://x/api/v1/api/v1/login",
        )
        .await;
        assert_eq!(res.status(), StatusCode::NOT_FOUND);
        assert!(res
            .headers()
            .get(header::CONTENT_TYPE)
            .map(|v| v.to_str().unwrap_or("").starts_with("application/json"))
            .unwrap_or(false));
    }

    #[tokio::test]
    async fn post_to_non_api_path_is_404() {
        let res = call(Method::POST, "http://x/index.html").await;
        assert_eq!(res.status(), StatusCode::NOT_FOUND);
    }

    #[tokio::test]
    async fn get_unknown_non_api_path_serves_spa() {
        let res = call(Method::GET, "http://x/some/spa/route").await;
        // index.html fallback (200 html) when web assets are embedded.
        assert_eq!(res.status(), StatusCode::OK);
        assert!(res
            .headers()
            .get(header::CONTENT_TYPE)
            .map(|v| v.to_str().unwrap_or("").starts_with("text/html"))
            .unwrap_or(false));
    }
}

#[cfg(test)]
mod event_window_tests {
    use super::*;

    async fn seeded() -> (crate::state::AppState, String) {
        let dir = std::env::temp_dir().join(format!("pihub-ev-{}", crate::db::new_id("")));
        std::fs::create_dir_all(&dir).unwrap();
        let cfg = crate::config::Config {
            database_url: format!("sqlite://{}?mode=rwc", dir.join("t.db").display()),
            max_conn: 1,
            ..Default::default()
        };
        let st = crate::state::AppState::build(cfg).await.unwrap();
        sqlx::query("INSERT INTO users (id, username, email, password_hash, role) VALUES (1,'u','u@e','x','admin')")
            .execute(&st.pool).await.unwrap();
        sqlx::query("INSERT INTO installations (id, user_id) VALUES ('inst_a',1)")
            .execute(&st.pool).await.unwrap();
        sqlx::query("INSERT INTO sessions (id, installation_id, owner_user_id, native_id) VALUES ('ss_a','inst_a',1,'n')")
            .execute(&st.pool).await.unwrap();
        for i in 0..5i64 {
            sqlx::query("INSERT INTO session_events (session_id, runtime_id, sequence, kind, class, payload) VALUES ('ss_a','rt_1',?1,'message.end','canonical','{}')")
                .bind(i).execute(&st.pool).await.unwrap();
        }
        // 1000 streaming deltas after the last content row (one busy turn)
        for i in 0..1000i64 {
            sqlx::query("INSERT INTO session_events (session_id, runtime_id, sequence, kind, class, payload) VALUES ('ss_a','rt_2',?1,'message.delta','intermediate','{}')")
                .bind(1000 + i).execute(&st.pool).await.unwrap();
        }
        (st, "ss_a".to_string())
    }

    #[tokio::test]
    async fn window_pages_content_not_deltas() {
        let (st, ss) = seeded().await;
        let q = EventsQuery { limit: Some(3), before: None };
        let (ev, has_more) = load_events(&st, &ss, &q).await.unwrap();
        let canon = ev.iter().filter(|e| e.class == "canonical").count();
        let inter = ev.iter().filter(|e| e.class == "intermediate").count();
        assert_eq!(canon, 3, "content window is limit content rows");
        assert_eq!(inter, 600, "in-progress delta tail included, bounded");
        assert!(has_more);
        assert_eq!(ev.first().unwrap().class, "canonical"); // ascending order kept
        // older pages: pure content, correct cursor semantics
        let oldest = ev.iter().find(|e| e.class == "canonical").unwrap().id;
        let q2 = EventsQuery { limit: Some(2), before: Some(oldest) };
        let (ev2, has_more2) = load_events(&st, &ss, &q2).await.unwrap();
        assert_eq!(ev2.len(), 2);
        assert!(!has_more2, "two content rows remain below cursor");
    }

    #[tokio::test]
    async fn superseded_rows_excluded() {
        let (st, ss) = seeded().await;
        sqlx::query("UPDATE session_events SET superseded = 1 WHERE class = 'canonical' AND id = (SELECT MIN(id) FROM session_events WHERE class='canonical')")
            .execute(&st.pool).await.unwrap();
        let q = EventsQuery { limit: Some(10), before: None };
        let (ev, _) = load_events(&st, &ss, &q).await.unwrap();
        assert_eq!(ev.iter().filter(|e| e.class == "canonical").count(), 4);
    }
}

#[cfg(test)]
mod ext_version_tests {
    #[tokio::test]
    async fn ext_bundle_version_is_stable_hex() {
        let v = super::ext_bundle_version();
        assert_eq!(v.len(), 12);
        assert!(v.chars().all(|c| c.is_ascii_hexdigit()));
        assert_eq!(super::ext_bundle_version(), v);
    }
}
