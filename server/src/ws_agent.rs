use std::time::Duration;

use axum::extract::ws::{Message, WebSocket, WebSocketUpgrade};
use axum::extract::{FromRequestParts, State};
use axum::response::Response;
use futures_util::{SinkExt, StreamExt};
use serde_json::{json, Value};

use crate::agents::RtKey;
use crate::error::BearerAuth;
use crate::db::now_ts;
use crate::model::*;
use crate::state::AppState;

pub const CLOSE_BAD_TOKEN: u16 = 4401;
pub const CLOSE_REVOKED: u16 = 4403;
pub const CLOSE_REPLACED: u16 = 4409;
pub const CLOSE_POLICY: u16 = 4008;

/// The token can ride the `Authorization` header, but that path leans on a
/// non-standard WebSocket option (the spec forbids custom headers on the
/// handshake, and the runtime only honors it as an extension). The standards
/// track is `Sec-WebSocket-Protocol`: the client offers `pi-hub-auth.<token>`
/// and the server echoes exactly that - the same trick GitHub and AWS use.
/// The header path stays accepted: old installs predate the protocol path,
/// and hand-rolled clients (tests, curl, ops) speak headers.
pub const AUTH_PROTOCOL_PREFIX: &str = "pi-hub-auth.";

/// `GET /api/v1/agent/ws` — bearer token auth happens before the upgrade.
pub async fn h_agent_ws(
    ws: WebSocketUpgrade,
    State(st): State<AppState>,
    mut parts: axum::http::request::Parts,
) -> Response {
    // A subprotocol-carried token becomes an Authorization header, so both
    // transports run through the identical auth path - no second code that
    // could forget expiry or revocation. An Authorization header, if present,
    // always wins: the header is what a careful client would mean.
    let offered = parts
        .headers
        .get(axum::http::header::SEC_WEBSOCKET_PROTOCOL)
        .and_then(|v| v.to_str().ok())
        .and_then(|v| {
            v.split(',')
                .map(str::trim)
                .find(|p| p.starts_with(AUTH_PROTOCOL_PREFIX))
                .map(|p| p.to_string())
        });
    let via_protocol = offered
        .as_deref()
        .and_then(|p| p.strip_prefix(AUTH_PROTOCOL_PREFIX))
        .filter(|t| !t.is_empty() && parts.headers.get(axum::http::header::AUTHORIZATION).is_none())
        .is_some();
    if via_protocol {
        if let Some(tok) = offered.as_deref().and_then(|p| p.strip_prefix(AUTH_PROTOCOL_PREFIX)) {
            if let Ok(v) = axum::http::HeaderValue::from_str(&format!("Bearer {tok}")) {
                parts.headers.insert(axum::http::header::AUTHORIZATION, v);
            }
        }
    }
    let auth = match BearerAuth::from_request_parts(&mut parts, &st).await {
        Ok(a) => a,
        Err(e) => {
            let code = match e.code().0 {
                "token_revoked" | "token_expired" | "forbidden" => CLOSE_REVOKED,
                _ => CLOSE_BAD_TOKEN,
            };
            return error_response(e.status(), code, &e.code().0);
        }
    };
    // Authentication is complete at this point: the upgrade itself cannot fail
    // for reasons we care about, so this is the accepted-connection path.
    // 4x headroom on purpose: at exactly max_event_bytes axum kills oversized
    // connections silently. Letting them through lets handle_text log a warn
    // and close with a policy code, so the failure is visible in server logs.
    // Echo once auth succeeded, whether the token rode the protocol or the
    // header: a client that offered protocols and gets no echo must (and
    // does) fail the connection, and new clients offer while also sending
    // the header for old servers.
    let ws = match &offered {
        Some(p) => ws.protocols([p.clone()]),
        _ => ws,
    };
    ws.max_message_size(st.cfg.max_event_bytes.saturating_mul(4))
        .on_upgrade(move |socket| run_agent(st, socket, auth))
}

fn error_response(status: u16, code: u16, message: &str) -> Response {
    axum::http::Response::builder()
        .status(status)
        .header("x-close-code", code.to_string())
        .body(axum::body::Body::from(message.to_string()))
        .unwrap()
}

async fn run_agent(st: AppState, socket: WebSocket, auth: BearerAuth) {
    // Outbound pump: DB work must never block writes towards the agent.
    let (txr, mut rx) = socket.split();
    let (otx, mut orx) = tokio::sync::mpsc::unbounded_channel::<Value>();
    let mut pump = tokio::spawn(async move {
        let mut txr = txr;
        while let Some(v) = orx.recv().await {
            if let Some(code) = policy_close(&v) {
                let _ = txr
                    .send(Message::Close(Some(axum::extract::ws::CloseFrame {
                        code,
                        reason: "closed by server".into(),
                    })))
                    .await;
                return code;
            }
            match serde_json::to_string(&v) {
                Ok(s) => {
                    if txr.send(Message::Text(s.into())).await.is_err() {
                        return 0;
                    }
                }
                Err(_) => {}
            }
        }
        0
    });

    // `hello` must be the first frame.
    let hello = match next_frame(&mut rx, Duration::from_secs(15)).await {
        Some((Message::Text(t), false)) => serde_json::from_str::<HelloIn>(&t).ok(),
        _ => None,
    };
    if hello.is_none() {
        // Nothing registered yet: ask the pump to close the transport with 4401.
        let _ = send_frame(&otx, &close_frame(CLOSE_BAD_TOKEN));
        let _ = pump.await;
        return;
    }
    let hello = hello.unwrap();
    let runtime_id = hello.runtime_id.clone();
    // runtime_id is agent-chosen and keys a global table: bound its shape so
    // a hostile token cannot stuff oversized or path-ish ids into runtimes.
    if runtime_id.len() > 128
        || !runtime_id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-')
    {
    {
        let _ = send_frame(&otx, &close_frame(4400)); // bad runtime_id shape
        let _ = pump.await;
        return;
    }
    }
    let machine_name: Option<String> = hello
        .machine_name
        .clone()
        .map(|m| m.chars().take(128).collect());
    let installation_id = auth.installation_id.clone();
    let key = RtKey {
        installation_id: installation_id.clone(),
        runtime_id: runtime_id.clone(),
    };

    // A live connection for this (installation, runtime) is replaced (4409).
    // A newer connection replaces the previous generation for this runtime.
    if let Some(old) = st.agents.get(&key) {
        let _ = old
            .sender
            .send(json!({ "v": 1, "type": "close", "code": CLOSE_REPLACED }));
    }

    let epoch = next_epoch(&st, &runtime_id, &installation_id).await;
    let capabilities = clean_caps(&hello.capabilities);
    let _ = crate::events::ensure_runtime(
        &st.pool,
        &runtime_id,
        &installation_id,
        epoch,
        &capabilities,
        hello.extension_version.as_deref(),
        hello.pi_version.as_deref(),
    )
    .await;
    sqlx::query("UPDATE agent_tokens SET last_seen_at = ?1 WHERE id = ?2")
        .bind(now_ts())
        .bind(auth.token_id)
        .execute(&st.pool)
        .await
        .ok();
    sqlx::query("UPDATE installations SET machine_name = COALESCE(?2, machine_name), last_seen_at = ?1 WHERE id = ?3")
        .bind(now_ts())
        .bind(&machine_name)
        .bind(&installation_id)
        .execute(&st.pool)
        .await
        .ok();

    // Register before computing the cursor so no dispatch can race ahead of us.
    st.agents.attach(
        key.clone(),
        crate::agents::Handle {
            epoch,
            sender: otx.clone(),
            capabilities: capabilities.clone(),
            user_id: auth.user_id,
        },
    );

    // Active session from hello: upsert + attach.
    let mut active_native: Option<String> = None;
    let mut active_session_stale = false;
    if let Some(as_) = &hello.active_session {
        if let Some(native) = as_.native_id.clone() {
            let m = SessionMetaIn {
                native_id: Some(native.clone()),
                path: as_.path.clone(),
                name: as_.name.clone(),
                cwd: as_.cwd.clone(),
                model: as_.model.clone(),
                thinking_level: as_.thinking_level.clone(),
                context_used: None,
                context_max: None,
            };
            match crate::events::upsert_session(
                &st.pool,
                &installation_id,
                auth.user_id,
                &runtime_id,
                &m,
                true,
            )
            .await
            {
                Ok(sid) => {
                    active_native = Some(native.clone());
                    // Refresh the (installation, native) -> session cache: the
                    // hello upsert is authoritative for this runtime.
                    crate::events::remember_session(&st, &installation_id, &native, &sid);
                    // The hub needs the authoritative snapshot whenever THIS
                    // session has no transcript yet, or when its canonical
                    // transcript was written by a different runtime: events an
                    // old runtime lost with its outbox can never be replayed,
                    // so only a full snapshot can heal the transcript.
                    let (rows, foreign): (i64, i64) = sqlx::query_as(
                        "SELECT COUNT(*), COALESCE(SUM(runtime_id <> ?2), 0) FROM session_events
                          WHERE session_id = ?1 AND class = 'canonical'
                            AND (kind LIKE 'message.%' OR kind LIKE 'tool.%')",
                    )
                    .bind(&sid)
                    .bind(&runtime_id)
                    .fetch_one(&st.pool)
                    .await
                    .unwrap_or((1, 1));
                    active_session_stale = rows == 0 || foreign > 0;
                    crate::events::set_session_active(
                        &st.pool,
                        &installation_id,
                        &native,
                        Some(&runtime_id),
                    )
                    .await
                    .ok();
                    crate::http::broadcast_session(&st, &sid).await;
                    // v3: a resume names its predecessor's file - fold the
                    // superseded row out of the live list immediately, not
                    // only once chain events prove the overlap.
                    if let Some(prev) = as_.continued_from_path.as_deref().filter(|p| !p.is_empty()) {
                        if let Some(pid) =
                            crate::events::adopt_predecessor(&st.pool, &installation_id, &sid, prev).await
                        {
                            crate::http::broadcast_session(&st, &pid).await;
                        }
                    }
                    // v3: presence follows the session. Whatever this runtime
                    // marked busy for OTHER sessions died the moment pi
                    // switched away - no "generating" ghosts on abandoned rows.
                    let retired =
                        crate::gauge::retire_runtime_presence(&st.pool, &installation_id, &runtime_id, Some(&native)).await;
                    for (gsid, gnative) in retired {
                        let _ = crate::events::set_session_active(
                            &st.pool,
                            &installation_id,
                            &gnative,
                            None,
                        )
                        .await;
                        crate::http::broadcast_session(&st, &gsid).await;
                    }
                }
                Err(e) => tracing::warn!(error = %e, "hello active session upsert failed"),
            }
        }
    }
    st.agents.set_active(key.clone(), active_native.clone());

    // Reconciliation cursor.
    // hello.ok carries the highest *contiguous* durable sequence.
    let stored = crate::events::durable_cursor(&st.pool, &runtime_id).await.unwrap_or(0);
    let rt_row = crate::events::runtime_row(&st.pool, &runtime_id).await.ok().flatten();
    let gap_from = rt_row.as_ref().and_then(|r| r.2);
    let event_count: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM session_events se JOIN sessions s ON s.id = se.session_id
          WHERE s.installation_id = ?1",
    )
    .bind(&installation_id)
    .fetch_one(&st.pool)
    .await
    .unwrap_or(0);
    let last_seq = stored;
    // Chain-mode runtimes (hello carries a ref advertisement) never use the
    // snapshot machinery: repair happens by fast-forward entry push, driven
    // by the ref comparison below. Legacy runtimes keep the old path.
    let chain_refs: Vec<crate::model::ChainRef> = hello.chain.clone().unwrap_or_default();
    let chain_mode = !chain_refs.is_empty();
    let needs_snapshot_val = !chain_mode
        && (crate::cursor::needs_snapshot(event_count, gap_from)
            || active_session_stale
            || hello.last_seq.map(|l| l > last_seq).unwrap_or(false));
    let hello_ok = HelloOk {
        v: 1,
        kind: "hello.ok",
        runtime_id: runtime_id.clone(),
        epoch,
        last_seq,
        needs_snapshot: needs_snapshot_val,
        heartbeat_interval_ms: st.cfg.heartbeat_interval_ms,
        max_frame_bytes: st.cfg.max_event_bytes,
        protocol: 1,
    };
    let needs_snapshot = needs_snapshot_val;
    if !send_frame(&otx, &serde_json::to_value(&hello_ok).unwrap_or(Value::Null)) {
        finish(&st, &key, epoch, &runtime_id, &mut pump).await;
        return;
    }
    if needs_snapshot {
        let reason = if event_count == 0 || active_session_stale { "cold" } else { "gap" };
        let _ = send_frame(&otx, &snapshot_request(reason));
    }
    // Ref negotiation (chain mode): any advertised tip that differs from the
    // stored ref triggers a chain.check; everything else is a no-op, which is
    // what a healthy reconnect looks like.
    for r in &chain_refs {
        let row: Option<(String, Option<String>)> = sqlx::query_as(
            "SELECT id, tip_entry_id FROM sessions WHERE installation_id = ?1 AND native_id = ?2",
        )
        .bind(&installation_id)
        .bind(&r.native_id)
        .fetch_optional(&st.pool)
        .await
        .unwrap_or(None);
        if let Some((sid, stip)) = row {
            crate::events::remember_session(&st, &installation_id, &r.native_id, &sid);
            if r.tip != stip {
                let _ = send_frame(
                    &otx,
                    &json!({
                        "v": 1,
                        "type": "chain.check",
                        "native_id": r.native_id,
                        "server_tip": stip,
                    }),
                );
            }
        }
    }
    crate::http::broadcast_installation(&st, &installation_id).await;
    // Dispatch trigger: runtime connect.
    for sid in active_session_ids(&st, &runtime_id).await {
        let _ = st.queue_tx.send(sid);
    }
    tracing::info!(
        installation_id = %installation_id,
        runtime_id = %runtime_id,
        epoch,
        last_seq,
        needs_snapshot,
        "agent runtime connected"
    );

    let mut hb = tokio::time::interval(Duration::from_millis(
        st.cfg.heartbeat_interval_ms.saturating_mul(4).max(60_000),
    ));
    let mut silent_ticks = 0u32;
    loop {
        tokio::select! {
            _ = &mut pump => break,
            frame = rx.next() => match frame {
                Some(Ok(Message::Text(t))) => {
                    silent_ticks = 0;
                    if handle_text(&st, &otx, &auth, &key, &runtime_id, &installation_id, epoch, t.as_str(), st.cfg.max_event_bytes, chain_mode).await {
                        break;
                    }
                }
                Some(Ok(Message::Binary(b))) => {
                    silent_ticks = 0;
                    if b.len() > st.cfg.max_event_bytes {
                        tracing::warn!(runtime_id, len = b.len(), "oversized ws frame (binary)");
                        let _ = send_frame(&otx, &close_frame(CLOSE_POLICY));
                        break;
                    }
                    let s = String::from_utf8_lossy(&b).to_string();
                    if handle_text(&st, &otx, &auth, &key, &runtime_id, &installation_id, epoch, &s, st.cfg.max_event_bytes, chain_mode).await {
                        break;
                    }
                }
                Some(Ok(Message::Ping(_))) | Some(Ok(Message::Pong(_))) => {}
                Some(Ok(Message::Close(_))) | None => break,
                Some(Err(e)) => {
                    tracing::debug!(error = %e, runtime_id, "agent ws read error");
                    break;
                }
            },
            _ = hb.tick() => {
                // Stale-link detection: 4 silent heartbeat intervals close the
                // socket so the extension reconnects and reconciles.
                silent_ticks += 1;
                if silent_ticks >= 4 {
                    tracing::warn!(runtime_id, "agent link stale");
                    let _ = send_frame(&otx, &close_frame(CLOSE_POLICY));
                    break;
                }
            }
        }
    }
    finish(&st, &key, epoch, &runtime_id, &mut pump).await;
}

async fn active_session_ids(st: &AppState, runtime_id: &str) -> Vec<String> {
    sqlx::query_scalar("SELECT id FROM sessions WHERE active_runtime_id = ?1")
        .bind(runtime_id)
        .fetch_all(&st.pool)
        .await
        .unwrap_or_default()
}

fn close_frame(code: u16) -> Value {
    json!({ "v": 1, "type": "close", "code": code })
}

fn send_frame(tx: &tokio::sync::mpsc::UnboundedSender<Value>, v: &Value) -> bool {
    tx.send(v.clone()).is_ok()
}

/// Next inbound frame with an optional deadline; also reports policy oversize.
async fn next_frame<S>(rx: &mut S, deadline: Duration) -> Option<(Message, bool)>
where
    S: futures_util::Stream<Item = Result<Message, axum::Error>> + Unpin,
{
    match tokio::time::timeout(deadline, rx.next()).await {
        Ok(Some(Ok(m))) => {
            let oversize = match &m {
                Message::Text(t) => t.len() > 64 * 1024,
                Message::Binary(b) => b.len() > 64 * 1024,
                _ => false,
            };
            Some((m, oversize))
        }
        _ => None,
    }
}

fn snapshot_request(reason: &str) -> Value {
    json!({ "v": 1, "type": "snapshot.request", "reason": reason })
}

fn policy_close(v: &Value) -> Option<u16> {
    if v.get("type").and_then(|t| t.as_str()) == Some("close") {
        v.get("code").and_then(|c| c.as_u64()).map(|c| c as u16)
    } else {
        None
    }
}

fn clean_caps(caps: &[String]) -> Vec<String> {
    caps.iter()
        .filter(|c| c.len() <= 32 && c.chars().all(|ch| ch.is_ascii_alphanumeric() || ch == '_'))
        .cloned()
        .collect()
}

/// (installation, native_id) -> session row id, refreshed through the cache.
pub async fn session_for_native(
    st: &AppState,
    installation_id: &str,
    native_id: &str,
) -> Option<String> {
    if let Some(sid) = crate::events::cached_session(st, installation_id, native_id) {
        return Some(sid);
    }
    // origin_hub_id = '' : machine agents only ever see sessions this hub
    // owns; federated replicas are invisible to the agent protocol
    let sid: Option<String> = sqlx::query_scalar(
        "SELECT id FROM sessions WHERE installation_id = ?1 AND native_id = ?2
           AND origin_hub_id = ''",
    )
    .bind(installation_id)
    .bind(native_id)
    .fetch_optional(&st.pool)
    .await
    .unwrap_or(None);
    if let Some(s) = &sid {
        crate::events::remember_session(st, installation_id, native_id, s);
    }
    sid
}

#[allow(clippy::too_many_arguments)]
async fn handle_text(
    st: &AppState,
    tx: &tokio::sync::mpsc::UnboundedSender<Value>,
    auth: &BearerAuth,
    key: &RtKey,
    runtime_id: &str,
    installation_id: &str,
    epoch: i64,
    text: &str,
    max_bytes: usize,
    chain_mode: bool,
) -> bool {
    if text.len() > max_bytes {
        tracing::warn!(runtime_id, len = text.len(), "oversized ws frame");
        let _ = send_frame(tx, &close_frame(CLOSE_POLICY));
        return true;
    }
    let frame: AgentFrame = match serde_json::from_str(text) {
        Ok(f) => f,
        Err(_) => return false,
    };
    match frame.kind.as_str() {
        // v3: gauges are their own frame, not smuggled event kinds. No event
        // row: a gauge is not history, and persisting it as one is how
        // "stale last write" resurfaced as transcript content (bug42 class).
        "gauge" => {
            let Ok(g) = serde_json::from_str::<serde_json::Value>(text) else { return false };
            if g["runtime_id"] != runtime_id {
                return false;
            }
            let native = g.get("session").and_then(|s| s.get("native_id")).and_then(Value::as_str);
            let Some(native) = native else { return false };
            let Some(sid) = session_for_native(st, installation_id, native).await else {
                tracing::debug!(runtime_id, native, "gauge for unknown session dropped");
                return false;
            };
            let key = g["key"].as_str().unwrap_or("");
            let stamp = g.get("stamp");
            let payload = g.get("payload").cloned().unwrap_or_else(|| Value::Object(Default::default()));
            if crate::gauge::set_gauge(&st.pool, &sid, key, stamp, &payload, Some(&runtime_id)).await {
                // Same browser effect presence had: summary broadcast feeds
                // the busy badge and the attention edge detector.
                crate::http::broadcast_session(st, &sid).await;
            }
        }
        "event" => match serde_json::from_str::<EventIn>(text) {
            Ok(ev) if ev.runtime_id == runtime_id => {
                let ingest = if chain_mode {
                    crate::events::ingest_event_chain(st, installation_id, auth.user_id, runtime_id, &ev).await
                } else {
                    crate::events::ingest_event(st, installation_id, auth.user_id, runtime_id, &ev).await
                };
                match ingest {
                    Ok(seq) => {
                        let ack = EventAck {
                            v: 1,
                            kind: "event.ack",
                            runtime_id: runtime_id.to_string(),
                            seq,
                        };
                        let _ = send_frame(tx, &serde_json::to_value(ack).unwrap_or(Value::Null));
                    }
                    Err(e) => {
                        // Always answer an event frame: an extension that never
                        // sees an ack parks its canonical stream forever. On
                        // ingest failure, ack the current cursor so the agent
                        // keeps its replay record and retries at its own pace.
                        tracing::warn!(error = %e, runtime_id, "event ingest failed");
                        let cur = crate::events::durable_cursor(&st.pool, runtime_id)
                            .await
                            .unwrap_or(0);
                        let ack = EventAck {
                            v: 1,
                            kind: "event.ack",
                            runtime_id: runtime_id.to_string(),
                            seq: cur,
                        };
                        let _ = send_frame(tx, &serde_json::to_value(ack).unwrap_or(Value::Null));
                    }
                }
            }
            _ => {}
        },
        "heartbeat" => match serde_json::from_str::<HeartbeatIn>(text) {
            Ok(hb) if hb.runtime_id == runtime_id => {
                sqlx::query("UPDATE runtimes SET last_heartbeat_at = ?1 WHERE runtime_id = ?2")
                    .bind(now_ts())
                    .bind(runtime_id)
                    .execute(&st.pool)
                    .await
                    .ok();
                sqlx::query("UPDATE installations SET last_seen_at = ?1 WHERE id = ?2")
                    .bind(now_ts())
                    .bind(installation_id)
                    .execute(&st.pool)
                    .await
                    .ok();
                let ok = HeartbeatOk {
                    v: 1,
                    kind: "heartbeat.ok",
                    ts: hb.ts.unwrap_or_else(|| now_unix()),
                };
                let _ = send_frame(tx, &serde_json::to_value(ok).unwrap_or(Value::Null));
            }
            _ => {}
        },
        "command.status" => match serde_json::from_str::<CommandStatusIn>(text) {
            Ok(cs) if cs.runtime_id == runtime_id => {
                if handle_command_status(st, installation_id, runtime_id, auth.user_id, &cs).await {
                    return true;
                }
            }
            _ => {}
        },
        "chain.have" if chain_mode => {
            match serde_json::from_str::<crate::chain::ChainHaveIn>(text) {
                Ok(h) if h.runtime_id == runtime_id => {
                    let sid = session_for_native(st, installation_id, &h.native_id).await;
                    let base = match sid {
                        Some(sid) => crate::chain::deepest_known(&st.pool, &sid, &h.ids)
                            .await
                            .unwrap_or(None),
                        None => None,
                    };
                    // Answer with the resolved base (or null): the client
                    // fast-forwards from it, or re-initializes from root.
                    let _ = send_frame(
                        tx,
                        &json!({
                            "v": 1,
                            "type": "chain.check",
                            "native_id": h.native_id,
                            "server_tip": base,
                        }),
                    );
                }
                _ => {}
            }
        }
        "chain.push" if chain_mode => {
            match serde_json::from_str::<crate::chain::ChainPushIn>(text) {
                Ok(p) if p.runtime_id == runtime_id => {
                    let sid = session_for_native(st, installation_id, &p.native_id).await;
                    match sid {
                        None => {
                            let _ = send_frame(
                                tx,
                                &json!({
                                    "v": 1, "type": "chain.reject", "native_id": p.native_id,
                                    "server_tip": null, "reason": "unknown_session"
                                }),
                            );
                        }
                        Some(sid) => match crate::chain::apply_push(st, installation_id, &sid, &p).await {
                            Ok(crate::chain::ApplyOutcome::Applied { tip, count, .. }) => {
                                let _ = send_frame(
                                    tx,
                                    &json!({
                                        "v": 1, "type": "chain.ack", "runtime_id": runtime_id,
                                        "native_id": p.native_id,
                                        "tip": if tip.is_empty() { Value::Null } else { json!(tip) },
                                        "applied": count,
                                    }),
                                );
                            }
                            Ok(crate::chain::ApplyOutcome::NotFastForward { server_tip }) => {
                                tracing::debug!(runtime_id, native_id = %p.native_id, "chain push not fast-forward; renegotiation requested");
                                let _ = send_frame(
                                    tx,
                                    &json!({
                                        "v": 1, "type": "chain.reject", "native_id": p.native_id,
                                        "server_tip": server_tip, "reason": "not_fast_forward"
                                    }),
                                );
                            }
                            Ok(crate::chain::ApplyOutcome::BadEntry(kind)) => {
                                let _ = send_frame(
                                    tx,
                                    &json!({
                                        "v": 1, "type": "chain.reject", "native_id": p.native_id,
                                        "server_tip": null, "reason": format!("bad_entry:{kind}")
                                    }),
                                );
                            }
                            Err(e) => {
                                tracing::warn!(error = %e, runtime_id, "chain push store error");
                                let _ = send_frame(
                                    tx,
                                    &json!({
                                        "v": 1, "type": "chain.reject", "native_id": p.native_id,
                                        "server_tip": null, "reason": "store_error"
                                    }),
                                );
                            }
                        },
                    }
                }
                _ => {}
            }
        }
        "hello" => {
            // Re-hello on the same socket bumps the epoch and replaces this connection.
            if let Ok(h) = serde_json::from_str::<HelloIn>(text) {
                let caps = clean_caps(&h.capabilities);
                let _ = next_epoch(st, runtime_id, installation_id).await;
                if let Some(old) = st.agents.get(key) {
                    st.agents.attach(
                        key.clone(),
                        crate::agents::Handle {
                            epoch: epoch + 1,
                            sender: old.sender.clone(),
                            capabilities: caps,
                            user_id: auth.user_id,
                        },
                    );
                }
                let stored =
                    crate::events::durable_cursor(&st.pool, runtime_id).await.unwrap_or(0);
                let ok = HelloOk {
                    v: 1,
                    kind: "hello.ok",
                    runtime_id: runtime_id.to_string(),
                    epoch: epoch + 1,
                    last_seq: stored,
                    needs_snapshot: false,
                    heartbeat_interval_ms: st.cfg.heartbeat_interval_ms,
                    max_frame_bytes: st.cfg.max_event_bytes,
                    protocol: 1,
                };
                let _ = send_frame(tx, &serde_json::to_value(ok).unwrap_or(Value::Null));
                let _ = h;
            }
        }
        other => {
            tracing::debug!(kind = other, runtime_id, "ignoring unknown agent frame type");
        }
    }
    false
}

async fn handle_command_status(
    st: &AppState,
    installation_id: &str,
    runtime_id: &str,
    user_id: i64,
    cs: &CommandStatusIn,
) -> bool {
    let valid = matches!(
        cs.status.as_str(),
        "acknowledged" | "executing" | "completed" | "failed" | "unknown"
    );
    if !valid {
        tracing::debug!(command_id = %cs.command_id, "invalid command status ignored");
        return false;
    }
    // Only the command's OWNER (the user it was dispatched for) may report on
    // it. Existence alone was not enough: any valid agent token that learned a
    // command id could complete it, or flip an in-flight one back to pending
    // for re-dispatch. Same-user multi-machine stays allowed.
    let owner: Option<i64> = sqlx::query_scalar("SELECT owner_user_id FROM commands WHERE id = ?1")
        .bind(&cs.command_id)
        .fetch_optional(&st.pool)
        .await
        .unwrap_or(None);
    if owner != Some(user_id) {
        tracing::warn!(command_id = %cs.command_id, "command status from non-owner rejected");
        return false;
    }
    st.agents
        .status_seen
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .insert(cs.command_id.clone());

    let terminal = crate::dispatch::is_terminal(cs.status.as_str());
    let _ = sqlx::query(
        "UPDATE commands SET status = ?2, error = COALESCE(?3, error),
                completed_at = CASE WHEN ?4 THEN ?5 ELSE completed_at END
          WHERE id = ?1",
    )
    .bind(&cs.command_id)
    .bind(&cs.status)
    .bind(&cs.error)
    .bind(terminal)
    .bind(now_ts())
    .execute(&st.pool)
    .await;
    if terminal {
        st.agents
            .in_flight
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .remove(&cs.command_id);
    }
    tracing::info!(
        command_id = %cs.command_id,
        status = %cs.status,
        runtime_id,
        "command status"
    );
    crate::audit::record(
        &st.pool,
        owner,
        Some(installation_id),
        "command",
        json!({"command_id": cs.command_id, "status": cs.status}),
    )
    .await;
    crate::dispatch::publish_command(st, &cs.command_id).await;
    if terminal {
        if let Some(cid) = command_session(st, &cs.command_id).await {
            let _ = st.queue_tx.send(cid);
        }
    }
    let _ = runtime_id;
    false
}

async fn command_session(st: &AppState, cid: &str) -> Option<String> {
    sqlx::query_scalar("SELECT session_id FROM commands WHERE id = ?1")
        .bind(cid)
        .fetch_optional(&st.pool)
        .await
        .ok()
        .flatten()
}

fn now_unix() -> i64 {
    time::OffsetDateTime::now_utc().unix_timestamp()
}

async fn next_epoch(st: &AppState, runtime_id: &str, installation_id: &str) -> i64 {
    let cur: Option<i64> = sqlx::query_scalar("SELECT epoch FROM runtimes WHERE runtime_id = ?1")
        .bind(runtime_id)
        .fetch_optional(&st.pool)
        .await
        .unwrap_or(None);
    let epoch = cur.unwrap_or(0) + 1;
    sqlx::query(
        "INSERT INTO runtimes (runtime_id, installation_id, epoch, connected_at)
         VALUES (?1, ?2, ?3, ?4)
         ON CONFLICT(runtime_id) DO UPDATE SET epoch = excluded.epoch, connected_at = excluded.connected_at,
                                               disconnected_at = NULL",
    )
    .bind(runtime_id)
    .bind(installation_id)
    .bind(epoch)
    .bind(now_ts())
    .execute(&st.pool)
    .await
    .ok();
    epoch
}

/// Teardown: deregister (only if we are still the live generation), mark the
/// runtime offline, resolve in-flight commands, refresh the UI.
async fn finish(
    st: &AppState,
    key: &RtKey,
    epoch: i64,
    runtime_id: &str,
    pump: &mut tokio::task::JoinHandle<u16>,
) {
    pump.abort();
    if st.agents.detach(key, epoch) {
        st.agents.clear_active_for_runtime(runtime_id);
        sqlx::query("UPDATE runtimes SET disconnected_at = ?1 WHERE runtime_id = ?2")
            .bind(now_ts())
            .bind(runtime_id)
            .execute(&st.pool)
            .await
            .ok();
        // A runtime that never synced anything leaves an empty registration
        // behind: remove the ghost while active_runtime_id still points at it.
        let ghosts = crate::events::drop_empty_sessions(&st.pool, runtime_id).await;
        if ghosts > 0 {
            tracing::info!(runtime_id, ghosts, "removed empty session registrations");
        }
        // v3: the sweep is driven by whoever PUBLISHED presence, not by the
        // session's active link - headless runs (pi -p) set busy without ever
        // claiming the field, and their presence must still die here.
        let sessions: Vec<(String, String)> = sqlx::query_as(
            "SELECT id, native_id FROM sessions WHERE active_runtime_id = ?1
             UNION SELECT s.id, s.native_id FROM gauges g
               JOIN sessions s ON s.id = g.session_id
              WHERE g.runtime_id = ?1 AND g.class = 'presence'
                AND s.installation_id = ?2",
        )
        .bind(runtime_id)
        .bind(&key.installation_id)
        .fetch_all(&st.pool)
        .await
        .unwrap_or_default();
        for (sid, native) in &sessions {
            // v3: presence is a live signal - the gauge dies with the
            // connection that published it (no frozen "generating" ghosts).
            crate::gauge::clear_presence(&st.pool, sid).await;
            let _ = crate::events::set_session_active(&st.pool, &key.installation_id, native, None).await;
            crate::http::broadcast_session(st, sid).await;
        }
        crate::dispatch::handle_runtime_disconnect(st, runtime_id).await;
        tracing::info!(installation_id = %key.installation_id, runtime_id, epoch, "agent runtime disconnected");
    }
    crate::http::broadcast_installation(st, &key.installation_id).await;
}

