use axum::extract::ws::{Message, WebSocket, WebSocketUpgrade};
use axum::extract::State;
use axum::http::{HeaderMap, StatusCode};
use axum::response::Response;
use futures_util::{SinkExt, StreamExt};
use serde_json::json;
use tokio::sync::broadcast;

use crate::model::{BrowserFrame, FanMsg, SESSION_COOKIE};
use crate::state::AppState;

const MAX_BROWSER_FRAME: usize = 8 * 1024;

/// `GET /api/v1/browser/ws` — cookie auth + same-origin check.
pub async fn h_browser_ws(
    ws: WebSocketUpgrade,
    State(st): State<AppState>,
    headers: HeaderMap,
) -> Response {
    let cookie = headers
        .get(axum::http::header::COOKIE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("");
    let token = match crate::http::cookie_value(cookie, SESSION_COOKIE) {
        Some(t) => t.to_string(),
        None => return unauthorized(),
    };
    let user = match crate::error::session_user(&st, &token).await {
        Ok(u) => u,
        Err(_) => return unauthorized(),
    };
    if let Some(origin) = headers.get(axum::http::header::ORIGIN).and_then(|v| v.to_str().ok()) {
        if !origin_allowed(&st, origin, &headers) {
            tracing::warn!(user_id = user.id, origin, "browser ws origin rejected");
            return forbidden("origin_not_allowed");
        }
    }
    ws.max_message_size(MAX_BROWSER_FRAME)
        .on_upgrade(move |socket| run_browser(st, socket, user))
}

fn unauthorized() -> Response {
    axum::http::Response::builder()
        .status(StatusCode::UNAUTHORIZED)
        .body(axum::body::Body::from("unauthorized"))
        .unwrap()
}

fn forbidden(msg: &str) -> Response {
    axum::http::Response::builder()
        .status(StatusCode::FORBIDDEN)
        .body(axum::body::Body::from(msg.to_string()))
        .unwrap()
}

fn host_of(v: &str) -> Option<String> {
    let v = v.trim();
    if let Some(rest) = v.strip_prefix("http://").or_else(|| v.strip_prefix("https://")) {
        Some(rest.trim_end_matches('/').to_string())
    } else {
        // "null" (opaque origin) is rejected.
        None
    }
}

/// Same-origin: Origin host must equal the Host header (or a configured origin).
fn origin_allowed(st: &AppState, origin: &str, headers: &HeaderMap) -> bool {
    let ohost = match host_of(origin) {
        Some(h) => h,
        None => return false,
    };
    let host = headers
        .get(axum::http::header::HOST)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .trim()
        .to_string();
    if !host.is_empty() && ohost == host {
        return true;
    }
    // Behind a proxy the public URL carries the canonical host.
    if let Some(pub_url) = &st.cfg.public_url {
        if let Some(p) = host_of(pub_url) {
            if ohost == p || p.ends_with(&ohost) {
                return true;
            }
        }
    }
    st.cfg
        .ws_extra_origins
        .iter()
        .any(|o| host_of(o).as_deref() == Some(ohost.as_str()))
}

async fn run_browser(st: AppState, socket: WebSocket, user: crate::model::UserOut) {
    let (mut tx, mut rx) = socket.split();
    let mut rx_fa = st.fanout.subscribe();

    // Fresh users get their current installation list so the UI is never empty
    // before the first change event.
    if st.take_dirty(user.id) {
        if let Ok(insts) = crate::http::own_installations_pub(&st, user.id).await {
            for i in insts {
                let _ = tx
                    .send(Message::Text(
                        serde_json::to_string(&BrowserFrame::InstallationUpsert {
                            v: 1,
                            installation: std::sync::Arc::new(i),
                        })
                        .unwrap_or_default()
                        .into(),
                    ))
                    .await;
            }
        }
    }

    let mut ping = tokio::time::interval(std::time::Duration::from_secs(30));
    loop {
        tokio::select! {
            m = rx_fa.recv() => match m {
                Ok(msg) => {
                    if let Some(text) = frame_for(&st, &user, &msg) {
                        if tx.send(Message::Text(text.into())).await.is_err() {
                            break;
                        }
                    }
                }
                Err(broadcast::error::RecvError::Lagged(n)) => {
                    tracing::debug!(user_id = user.id, skipped = n, "browser subscriber lagged");
                    if tx
                        .send(Message::Text(
                            json!({"v": 1, "type": "resync", "reason": "lagged"}).to_string().into(),
                        ))
                        .await
                        .is_err()
                    {
                        break;
                    }
                }
                Err(broadcast::error::RecvError::Closed) => break,
            },
            _ = ping.tick() => {
                if tx.send(Message::Ping(Vec::new().into())).await.is_err() {
                    break;
                }
            }
            frame = rx.next() => match frame {
                Some(Ok(Message::Text(t))) => {
                    if let Ok(v) = serde_json::from_str::<serde_json::Value>(&t) {
                        if v.get("type").and_then(|x| x.as_str()) == Some("ping") {
                            if tx.send(Message::Text(
                                json!({"v": 1, "type": "pong"}).to_string().into(),
                            )).await.is_err() { break; }
                        }
                    }
                }
                Some(Ok(Message::Close(_))) | None => break,
                Some(Err(_)) => break,
                Some(Ok(_)) => {}
            }
        }
    }
}

/// ACL filter + wire encoding for one fan-out message.
fn frame_for(_st: &AppState, user: &crate::model::UserOut, msg: &FanMsg) -> Option<String> {
    let visible = |owner: Option<i64>| match owner {
        Some(o) => o == user.id,
        None => false,
    };
    let f = match msg {
        FanMsg::Event { owner, event, .. } => {
            if !visible(*owner) {
                return None;
            }
            BrowserFrame::SessionEvent {
                v: 1,
                event: event.clone(),
            }
        }
        FanMsg::Session { owner, session } => {
            if !visible(*owner) {
                return None;
            }
            BrowserFrame::SessionUpsert {
                v: 1,
                session: session.clone(),
            }
        }
        FanMsg::Installation { owner, installation } => {
            if !visible(*owner) {
                return None;
            }
            BrowserFrame::InstallationUpsert {
                v: 1,
                installation: installation.clone(),
            }
        }
        FanMsg::Command { owner, command, .. } => {
            if !visible(*owner) {
                return None;
            }
            BrowserFrame::CommandUpdate {
                v: 1,
                command: command.clone(),
            }
        }
    };
    serde_json::to_string(&f).ok()
}
