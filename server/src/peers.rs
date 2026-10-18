//! Hub-to-hub federation (docs/federation-design.md, docs/federation-plan.md).
//!
//! Dormant with zero peer rows: nothing dials, nothing advertises, no wire
//! change. When peers exist, each link speaks ONE symmetric dialect -
//! advertise refs, want what's missing, push what's asked. Dial vs accept
//! only decides who connects and who authenticates; data flows both ways,
//! always owner -> replica, because refs only advertise sessions with
//! origin_hub_id = '' (owned here). That one rule is the entire loop guard:
//! replicas can never be re-served, so cycles have nothing to circulate.
//!
//! Worst case is a resync - the same law as the agent protocol. Gauges ride
//! refs and apply through the shared LWW engine. Nothing here stores truth
//! of its own.

use std::collections::{HashMap, HashSet};

use futures_util::{SinkExt, StreamExt};
use serde_json::{Value, json};
use sqlx::SqlitePool;

use crate::chain::{ChainEntryIn, ChainPushIn};
use crate::state::AppState;

// ---------------------------------------------------------------------------
// wire dialect (all frames symmetric)
// ---------------------------------------------------------------------------
// hello        {hub_id, label}            -> hello.ok {hub_id}
// refs         {sessions:[{native_id, path, cwd, name, tip, entry_count,
//                          busy?, busy_stamp?}]}
// want         {wants:[{native_id, base|null}]}
// push         {native_id, base|null, entries:[ChainEntryIn...]}
// push.ack     {native_id, tip|null, applied, error?}
// heartbeat/.ok {ts}

/// Server-to-server chunk ceiling. The 64KB tungstenite default (and the
/// per-event max_event_bytes, which guards CLIENT frames) are both wrong
/// here: these frames are our own 400-entry chain chunks. Both directions
/// must agree; keep one constant, one number.
pub const PEER_MAX_FRAME: usize = 8 * 1024 * 1024;

/// Split chain entries so no serialized push frame can approach the
/// ceiling above (tool.end payloads with big outputs vary wildly in size;
/// counting entries would let a few blow the frame).
fn chunk_by_bytes(entries: Vec<Value>, max_bytes: usize) -> Vec<Vec<Value>> {
    let mut out: Vec<Vec<Value>> = Vec::new();
    let mut cur: Vec<Value> = Vec::new();
    let mut len = 2usize; // "[]"
    for e in entries {
        let el = serde_json::to_string(&e).map(|s| s.len()).unwrap_or(0) + 1;
        if len + el > max_bytes && !cur.is_empty() {
            out.push(std::mem::take(&mut cur));
            len = 2;
        }
        len += el;
        cur.push(e);
    }
    if !cur.is_empty() {
        out.push(cur);
    }
    out
}

fn frame(kind: &str, payload: Value) -> Value {
    let mut m = serde_json::Map::new();
    m.insert("v".into(), json!(1));
    m.insert("type".into(), json!(kind));
    if let Value::Object(o) = payload {
        for (k, v) in o {
            m.insert(k, v);
        }
    }
    Value::Object(m)
}

// ---------------------------------------------------------------------------
// socket abstraction: axum (accepted) and tokio-tungstenite (dialed)
// ---------------------------------------------------------------------------

type TtStream = tokio_tungstenite::WebSocketStream<
    tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>,
>;

pub enum Skt {
    Axum(axum::extract::ws::WebSocket),
    Dialed(TtStream),
}

// Object-safe halves. split() hands the receive and send directions to
// independent owners, so the link's read loop and writer pump never fight
// over one &mut.
trait WsRecv: Send {
    fn next_text<'a>(
        &'a mut self,
    ) -> std::pin::Pin<Box<dyn std::future::Future<Output = Option<String>> + Send + 'a>>;
}

trait WsSend: Send {
    fn send_text<'a>(
        &'a mut self,
        s: String,
    ) -> std::pin::Pin<Box<dyn std::future::Future<Output = bool> + Send + 'a>>;
}

type BoxRecv = Box<dyn WsRecv>;
type BoxSend = Box<dyn WsSend>;

use futures_util::stream::{SplitSink, SplitStream};

struct AxRecv(SplitStream<std::pin::Pin<Box<axum::extract::ws::WebSocket>>>);
struct AxSend(SplitSink<std::pin::Pin<Box<axum::extract::ws::WebSocket>>, axum::extract::ws::Message>);
struct TtRecv(SplitStream<TtStream>);
struct TtSend(SplitSink<TtStream, tokio_tungstenite::tungstenite::Message>);

impl WsRecv for AxRecv {
    fn next_text<'a>(
        &'a mut self,
    ) -> std::pin::Pin<Box<dyn std::future::Future<Output = Option<String>> + Send + 'a>> {
        Box::pin(async move {
            use axum::extract::ws::Message as AM;
            match self.0.next().await {
                Some(Ok(AM::Text(t))) => Some(t.to_string()),
                Some(Ok(AM::Close(_))) | Some(Err(_)) | None => None,
                Some(Ok(_)) => Some(String::new()), // ping/pong/binary: keep-alive only
            }
        })
    }
}

impl WsSend for AxSend {
    fn send_text<'a>(
        &'a mut self,
        s: String,
    ) -> std::pin::Pin<Box<dyn std::future::Future<Output = bool> + Send + 'a>> {
        Box::pin(async move {
            use axum::extract::ws::Message as AM;
            self.0.send(AM::Text(s.into())).await.is_ok()
        })
    }
}

impl WsRecv for TtRecv {
    fn next_text<'a>(
        &'a mut self,
    ) -> std::pin::Pin<Box<dyn std::future::Future<Output = Option<String>> + Send + 'a>> {
        Box::pin(async move {
            use tokio_tungstenite::tungstenite::Message as TM;
            match self.0.next().await {
                Some(Ok(TM::Text(t))) => Some(t.to_string()),
                Some(Ok(TM::Close(_))) | Some(Err(_)) | None => None,
                Some(Ok(_)) => Some(String::new()),
            }
        })
    }
}

impl WsSend for TtSend {
    fn send_text<'a>(
        &'a mut self,
        s: String,
    ) -> std::pin::Pin<Box<dyn std::future::Future<Output = bool> + Send + 'a>> {
        Box::pin(async move {
            use tokio_tungstenite::tungstenite::Message as TM;
            self.0.send(TM::Text(s.into())).await.is_ok()
        })
    }
}

fn split(skt: Skt) -> (BoxRecv, BoxSend) {
    use futures_util::StreamExt;
    match skt {
        Skt::Axum(ws) => {
            let (si, so) = Box::pin(ws).split();
            (Box::new(AxRecv(so)), Box::new(AxSend(si)))
        }
        Skt::Dialed(ws) => {
            let (si, so) = ws.split();
            (Box::new(TtRecv(so)), Box::new(TtSend(si)))
        }
    }
}

// ---------------------------------------------------------------------------
// peer registry
// ---------------------------------------------------------------------------

pub struct PeerRow {
    pub id: String,
    pub hub_id: Option<String>,
    pub label: String,
    pub direction: String,
    pub endpoint: Option<String>,
    pub state: String,
    pub owner_user: i64,
}

type PeerTuple = (String, Option<String>, String, String, Option<String>, String, i64);

fn row_to_peer(t: PeerTuple) -> PeerRow {
    let (id, hub_id, label, direction, endpoint, state, owner_user) = t;
    PeerRow { id, hub_id, label, direction, endpoint, state, owner_user }
}

const PEER_COLS: &str =
    "SELECT id, hub_id, label, direction, endpoint, state, owner_user FROM peers";

pub async fn list_peers(pool: &SqlitePool) -> Vec<Value> {
    let rows: Vec<(String, Option<String>, String, String, Option<String>, String, i64, Option<String>)> =
        match sqlx::query_as(
            "SELECT id, hub_id, label, direction, endpoint, state, owner_user, last_seen_at
               FROM peers ORDER BY created_at",
        )
        .fetch_all(pool)
        .await
        {
            Ok(r) => r,
            Err(_) => return Vec::new(),
        };
    rows.into_iter()
        .map(|(id, hub_id, label, direction, endpoint, state, owner_user, last_seen)| {
            json!({
                "id": id, "hub_id": hub_id, "label": label, "direction": direction,
                "endpoint": endpoint, "state": state, "owner_user": owner_user,
                "last_seen_at": last_seen,
            })
        })
        .collect()
}

/// Mint a pairing. The raw secret is returned once, to be carried by hand to
/// the other hub (dial rows keep it; accept rows keep only the hash - same
/// discipline as machine tokens).
/// `secret` must be the counterpart's minted secret for 'dial' rows (the
/// human pastes it across); minted fresh for 'accept' rows and returned once.
pub async fn create_peer(
    pool: &SqlitePool,
    owner_user: i64,
    label: &str,
    direction: &str,
    endpoint: Option<&str>,
    secret: Option<&str>,
) -> Option<(String, String)> {
    if !matches!(direction, "dial" | "accept") || label.trim().is_empty() {
        return None;
    }
    if direction == "dial" && endpoint.filter(|e| e.starts_with("http")).is_none() {
        return None;
    }
    let raw: String = match (direction, secret) {
        ("dial", Some(s)) if s.starts_with("phpeer_") => s.to_string(),
        ("dial", _) => return None, // dial without the pasted secret is meaningless
        (_, _) => {
            let mut b = [0u8; 24];
            crate::auth::fill_random(&mut b);
            format!("phpeer_{}", hex::encode(b))
        }
    };
    let hash = crate::auth::sha256_hex(&raw);
    let id = crate::db::new_id("ph");
    let r = sqlx::query(
        "INSERT INTO peers (id, label, direction, endpoint, token_hash, token_secret,
                            owner_user, state)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, 'down')",
    )
    .bind(&id)
    .bind(label.trim())
    .bind(direction)
    .bind(endpoint)
    .bind(&hash)
    .bind(if direction == "dial" { Some(raw.clone()) } else { None })
    .bind(owner_user)
    .execute(pool)
    .await;
    match r {
        Ok(_) => Some((id, raw)),
        Err(e) => {
            tracing::warn!(error = %e, "peer create failed");
            None
        }
    }
}

pub async fn delete_peer(pool: &SqlitePool, id: &str) -> bool {
    // replicas go with the pairing: their owner chose to unlink the machine
    let inst: Option<String> =
        sqlx::query_scalar("SELECT installation_id FROM peer_installations WHERE peer_id = ?1")
            .bind(id)
            .fetch_optional(pool)
            .await
            .ok()
            .flatten();
    if let Some(i) = inst {
        let _ = sqlx::query("DELETE FROM sessions WHERE installation_id = ?1")
            .bind(i)
            .execute(pool)
            .await;
    }
    matches!(
        sqlx::query("DELETE FROM peers WHERE id = ?1").bind(id).execute(pool).await,
        Ok(r) if r.rows_affected() > 0
    )
}

pub async fn accept_auth(pool: &SqlitePool, secret: &str) -> Option<PeerRow> {
    let hash = crate::auth::sha256_hex(secret);
    sqlx::query_as::<_, PeerTuple>(&format!(
        "{PEER_COLS} WHERE token_hash = ?1 AND direction = 'accept' AND state <> 'disabled'"
    ))
    .bind(hash)
    .fetch_optional(pool)
    .await
    .ok()
    .flatten()
    .map(row_to_peer)
}

async fn set_state(pool: &SqlitePool, peer_id: &str, state: &str) {
    let _ = sqlx::query("UPDATE peers SET state = ?2, last_seen_at = ?3 WHERE id = ?1")
        .bind(peer_id)
        .bind(state)
        .bind(crate::db::now_ts())
        .execute(pool)
        .await;
}

pub async fn peer_installation(st: &AppState, peer: &PeerRow) -> Result<String, sqlx::Error> {
    if let Some(i) = sqlx::query_scalar::<_, String>(
        "SELECT installation_id FROM peer_installations WHERE peer_id = ?1",
    )
    .bind(&peer.id)
    .fetch_optional(&st.pool)
    .await?
    {
        return Ok(i);
    }
    let inst = crate::db::new_id("inst");
    sqlx::query("INSERT INTO installations (id, user_id, machine_name) VALUES (?1, ?2, ?3)")
        .bind(&inst)
        .bind(peer.owner_user)
        .bind(format!("peer:{}", peer.label))
        .execute(&st.pool)
        .await?;
    sqlx::query("INSERT INTO peer_installations (peer_id, installation_id) VALUES (?1, ?2)")
        .bind(&peer.id)
        .bind(&inst)
        .execute(&st.pool)
        .await?;
    Ok(inst)
}

// ---------------------------------------------------------------------------
// refs: what we own, right now
// ---------------------------------------------------------------------------

pub async fn owned_refs(pool: &SqlitePool, touched: Option<&HashSet<String>>) -> Vec<Value> {
    // `touched` carries session ids (what broadcast_session signals); the
    // frame body carries native ids (what the peer keys on) - keep both.
    let rows: Vec<(String, String, Option<String>, Option<String>, Option<String>, Option<String>, i64, Option<i64>, Option<String>)> = sqlx::query_as(
        "SELECT s.id, s.native_id, s.native_path, s.cwd, s.name, s.tip_entry_id, s.entry_count,
                b.stamp, b.value
           FROM sessions s
           LEFT JOIN gauges b ON b.session_id = s.id AND b.key = 'busy'
          WHERE s.origin_hub_id = ''
          ORDER BY s.updated_at DESC LIMIT 500",
    )
    .fetch_all(pool)
    .await
    .unwrap_or_default();
    rows.into_iter()
        .filter(|(id, ..)| touched.map(|t| t.contains(id)).unwrap_or(true))
        .map(|(_id, native, path, cwd, name, tip, ec, busy_stamp, busy_val)| {
            let mut j = json!({
                "native_id": native, "path": path, "cwd": cwd, "name": name,
                "tip": tip, "entry_count": ec,
            });
            if let (Some(stamp), Some(val)) = (busy_stamp, busy_val) {
                if let Ok(v) = serde_json::from_str::<Value>(&val) {
                    if let Some(busy) = v["busy"].as_bool() {
                        j["busy"] = json!(busy);
                        j["busy_stamp"] = json!(stamp);
                    }
                }
            }
            j
        })
        .collect()
}

// ---------------------------------------------------------------------------
// replica application
// ---------------------------------------------------------------------------

async fn ensure_replica(
    st: &AppState,
    peer: &PeerRow,
    installation: &str,
    remote: &Value,
) -> Option<String> {
    let native = remote["native_id"].as_str()?;
    let existing: Option<String> = sqlx::query_scalar(
        "SELECT id FROM sessions WHERE installation_id = ?1 AND native_id = ?2",
    )
    .bind(installation)
    .bind(native)
    .fetch_optional(&st.pool)
    .await
    .ok()
    .flatten();
    if let Some(id) = existing {
        return Some(id);
    }
    let id = crate::db::new_id("ss");
    let r = sqlx::query(
        "INSERT INTO sessions (id, installation_id, owner_user_id, native_id, native_path,
                               name, cwd, origin_hub_id)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
    )
    .bind(&id)
    .bind(installation)
    .bind(peer.owner_user)
    .bind(native)
    .bind(remote["path"].as_str())
    .bind(remote["name"].as_str())
    .bind(remote["cwd"].as_str())
    .bind(peer.hub_id.clone().unwrap_or_default())
    .execute(&st.pool)
    .await;
    match r {
        Ok(_) => Some(id),
        Err(e) => {
            tracing::warn!(error = %e, "replica session insert failed");
            None
        }
    }
}

async fn apply_refs(st: &AppState, peer: &PeerRow, installation: &str, sessions: &[Value]) {
    for s in sessions {
        let Some(sid) = ensure_replica(st, peer, installation, s).await else { continue };
        if let (Some(stamp), Some(busy)) = (s["busy_stamp"].as_i64(), s["busy"].as_bool()) {
            crate::gauge::set_gauge(
                &st.pool,
                &sid,
                "busy",
                Some(&json!(stamp)),
                &json!({"busy": busy, "stamp": stamp}),
                Some(&format!("{}/peer", peer.hub_id.clone().unwrap_or_default())),
            )
            .await;
        }
    }
}

async fn wants_from(st: &AppState, installation: &str, sessions: &[Value]) -> Vec<Value> {
    let mut wants = Vec::new();
    for s in sessions {
        let Some(native) = s["native_id"].as_str() else { continue };
        if s["entry_count"].as_i64().unwrap_or(0) == 0 && s["tip"].as_str().is_none() {
            continue;
        }
        // One-tuple decode, not query_scalar: the sqlite driver decodes a
        // NULL TEXT column as Some("") through a bare Option<String> scalar,
        // and a phantom base turns every reinit want into a rejected
        // fast-forward push. Tuples go through FromRow, which honors NULL.
        let local_tip: Option<(Option<String>,)> = sqlx::query_as(
            "SELECT tip_entry_id FROM sessions WHERE installation_id = ?1 AND native_id = ?2",
        )
        .bind(installation)
        .bind(native)
        .fetch_optional(&st.pool)
        .await
        .ok()
        .flatten();
        match local_tip {
            None => wants.push(json!({"native_id": native, "base": Value::Null})),
            Some((None,)) => wants.push(json!({"native_id": native, "base": Value::Null})),
            Some((Some(t),)) if Some(t.as_str()) != s["tip"].as_str() => {
                wants.push(json!({"native_id": native, "base": json!(t)}))
            }
            _ => {}
        }
    }
    wants
}

async fn apply_wants(st: &AppState, wants: &[Value], out: &tokio::sync::mpsc::UnboundedSender<String>) {
    for w in wants {
        let Some(native) = w["native_id"].as_str() else { continue };
        let base = w["base"].as_str();
        let session: Option<(String, Option<String>)> = sqlx::query_as(
            "SELECT id, tip_entry_id FROM sessions
              WHERE origin_hub_id = '' AND native_id = ?1
              ORDER BY updated_at DESC LIMIT 1",
        )
        .bind(native)
        .fetch_optional(&st.pool)
        .await
        .unwrap_or(None);
        let Some((sid, own_tip)) = session else { continue };
        let entries = match base {
            None => chain_entries_since(&st.pool, &sid, None).await,
            Some(b) => {
                let desc = chain_entries_since(&st.pool, &sid, Some(b)).await;
                if desc.is_empty() && own_tip.as_deref() != Some(b) {
                    // their base is not in our DAG - histories diverged;
                    // reinit is the honest answer
                    chain_entries_since(&st.pool, &sid, None).await
                } else {
                    desc
                }
            }
        };
        if entries.is_empty() && base.is_some() {
            continue;
        }
        for chunk in chunk_by_bytes(entries, PEER_MAX_FRAME / 2) {
            let f = frame(
                "push",
                json!({"native_id": native, "base": base, "entries": chunk}),
            );
            let _ = out.send(serde_json::to_string(&f).unwrap());
        }
    }
}

async fn chain_entries_since(pool: &SqlitePool, session_id: &str, base: Option<&str>) -> Vec<Value> {
    let rows = match base {
        None => sqlx::query_as::<_, (String, Option<String>, String, String)>(
            "SELECT entry_id, parent_id, kind, payload FROM session_events
              WHERE session_id = ?1 AND entry_id IS NOT NULL AND superseded = 0
              ORDER BY id",
        )
        .bind(session_id)
        .fetch_all(pool)
        .await,
        Some(b) => sqlx::query_as::<_, (String, Option<String>, String, String)>(
            "WITH RECURSIVE d AS (
               SELECT id, entry_id, parent_id, kind, payload FROM session_events
                 WHERE session_id = ?1 AND parent_id = ?2 AND superseded = 0
               UNION ALL
               SELECT e.id, e.entry_id, e.parent_id, e.kind, e.payload FROM session_events e
                 JOIN d ON e.parent_id = d.entry_id
                WHERE e.session_id = ?1 AND e.superseded = 0
             )
             SELECT entry_id, parent_id, kind, payload FROM d ORDER BY id",
        )
        .bind(session_id)
        .bind(b)
        .fetch_all(pool)
        .await,
    }
    .unwrap_or_default();
    rows.into_iter()
        .map(|(entry_id, parent_id, kind, payload)| {
            let p: Value = serde_json::from_str(&payload).unwrap_or(Value::Null);
            json!({"entry_id": entry_id, "parent_id": parent_id, "kind": kind, "payload": p})
        })
        .collect()
}

// ---------------------------------------------------------------------------
// the link: one read loop, one writer pump, both roles
// ---------------------------------------------------------------------------

pub async fn run_link(st: AppState, mut peer: PeerRow, skt: Skt) {
    let (mut rd, mut wr) = split(skt);
    let installation = match peer_installation(&st, &peer).await {
        Ok(i) => i,
        Err(e) => {
            tracing::warn!(error = %e, "peer installation failed");
            return;
        }
    };
    set_state(&st.pool, &peer.id, "up").await;

    let (otx, mut orx) = tokio::sync::mpsc::unbounded_channel::<String>();
    // writer pump: sole owner of the send half; FIFO order, no await races
    // against the read loop.
    let pump = tokio::spawn(async move {
        while let Some(text) = orx.recv().await {
            if !wr.send_text(text).await {
                break;
            }
        }
    });

    let hello = frame("hello", json!({"hub_id": st.hub_id, "label": hub_label()}));
    let _ = otx.send(serde_json::to_string(&hello).unwrap());

    let mut ticker = tokio::time::interval(std::time::Duration::from_secs(25));
    let mut sigs = st.peer_tx.subscribe();
    let mut touched: HashSet<String> = HashSet::new();
    let mut alive = true;
    while alive {
        tokio::select! {
            _ = ticker.tick() => {
                let refs = owned_refs(&st.pool, None).await;
                send_refs(&otx, &refs);
            }
            sig = sigs.recv() => {
                // The wake value IS a signal - insert it before draining.
                // (Dropping it meant isolated changes - a lone busy gauge,
                // a single chain advance - waited for an unrelated signal
                // or the slow ticker to ever replicate.)
                if let Ok(id) = sig { touched.insert(id); }
                while let Ok(id) = sigs.try_recv() { touched.insert(id); }
                tokio::time::sleep(std::time::Duration::from_millis(250)).await;
                while let Ok(id) = sigs.try_recv() { touched.insert(id); }
                if !touched.is_empty() {
                    let refs = owned_refs(&st.pool, Some(&touched)).await;
                    send_refs(&otx, &refs);
                    touched.clear();
                }
            }
            text = rd.next_text() => {
                let Some(text) = text else { alive = false; break };
                let Ok(f) = serde_json::from_str::<Value>(&text) else { continue };
                match f["type"].as_str().unwrap_or_default() {
                    "hello" | "hello.ok" => {
                        let theirs = f["hub_id"].as_str().unwrap_or_default();
                        if theirs.is_empty() || theirs == st.hub_id {
                            tracing::warn!("peer identity invalid or self-link; closing");
                            alive = false;
                            break;
                        }
                        // one link per remote hub (plan rule 4): pairing the
                        // same two hubs in BOTH directions would otherwise
                        // run two links replicating the same rows, and the
                        // UNIQUE(hub_id) bind makes the loser a zombie row
                        let dup: Option<String> = sqlx::query_scalar(
                            "SELECT id FROM peers WHERE hub_id = ?1 AND id <> ?2",
                        )
                        .bind(theirs)
                        .bind(&peer.id)
                        .fetch_optional(&st.pool)
                        .await
                        .unwrap_or(None);
                        if dup.is_some() {
                            tracing::warn!(hub_id = theirs,
                                "hub already linked on another row; refusing second link");
                            alive = false;
                            break;
                        }
                        match peer.hub_id.as_deref() {
                            None => {
                                let _ = sqlx::query("UPDATE peers SET hub_id = ?1 WHERE id = ?2")
                                    .bind(theirs).bind(&peer.id).execute(&st.pool).await;
                                peer.hub_id = Some(theirs.to_string());
                            }
                            Some(known) if known != theirs => {
                                tracing::warn!(expected = known, got = theirs,
                                    "peer hub mismatch; closing");
                                alive = false;
                                break;
                            }
                            _ => {}
                        }
                        if f["type"] == "hello" {
                            let ok = frame("hello.ok", json!({"hub_id": st.hub_id}));
                            let _ = otx.send(serde_json::to_string(&ok).unwrap());
                        }
                        let refs = owned_refs(&st.pool, None).await;
                        send_refs(&otx, &refs);
                    }
                    "refs" => {
                        if let Some(sessions) = f["sessions"].as_array() {
                            apply_refs(&st, &peer, &installation, sessions).await;
                            let wants = wants_from(&st, &installation, sessions).await;
                            if !wants.is_empty() {
                                let w = frame("want", json!({"wants": wants}));
                                let _ = otx.send(serde_json::to_string(&w).unwrap());
                            }
                        }
                    }
                    "want" => {
                        if let Some(wants) = f["wants"].as_array() {
                            apply_wants(&st, wants, &otx).await;
                        }
                    }
                    "push" => {
                        let native = f["native_id"].as_str().unwrap_or_default().to_string();
                        let mut applied = 0i64;
                        let mut err: Option<String> = None;
                        let mut tip: Option<String> = None;
                        let remote = json!({"native_id": native});
                        if let Some(sid) =
                            ensure_replica(&st, &peer, &installation, &remote).await
                        {
                            let entries: Vec<ChainEntryIn> = f["entries"]
                                .as_array()
                                .map(|a| a.iter().filter_map(|e| serde_json::from_value(e.clone()).ok()).collect())
                                .unwrap_or_default();
                            let push = ChainPushIn {
                                runtime_id: format!("{}/peer",
                                    peer.hub_id.clone().unwrap_or_default()),
                                native_id: native.clone(),
                                base: f["base"].as_str().map(String::from),
                                entries,
                            };
                            match crate::chain::apply_push(&st, &installation, &sid, &push).await {
                                Ok(crate::chain::ApplyOutcome::Applied { tip: t, count, .. }) => {
                                    tip = Some(t);
                                    applied = count;
                                }
                                Ok(other) => {
                                    err = Some(match other {
                                        crate::chain::ApplyOutcome::NotFastForward { server_tip } =>
                                            format!("not_fast_forward:{}", server_tip.unwrap_or_default()),
                                        crate::chain::ApplyOutcome::BadEntry(k) =>
                                            format!("bad_entry:{k}"),
                                        _ => "rejected".into(),
                                    });
                                }
                                Err(e) => err = Some(e.to_string()),
                            }
                            if applied > 0 {
                                crate::http::broadcast_session(&st, &sid).await;
                            }
                        }
                        let ack = frame("push.ack",
                            json!({"native_id": native, "tip": tip,
                                   "applied": applied, "error": err}));
                        let _ = otx.send(serde_json::to_string(&ack).unwrap());
                    }
                    "push.ack" => {
                        if let Some(e) = f["error"].as_str() {
                            tracing::warn!(error = e, native = %f["native_id"],
                                "peer push rejected");
                        }
                    }
                    "heartbeat" => {
                        let ok = frame("heartbeat.ok", json!({"ts": f["ts"]}));
                        let _ = otx.send(serde_json::to_string(&ok).unwrap());
                    }
                    "heartbeat.ok" => {}
                    other => tracing::debug!(frame = other, "unknown peer frame ignored"),
                }
            }
        }
    }
    drop(otx);
    let _ = tokio::time::timeout(std::time::Duration::from_millis(200), async {
        let _ = pump.await;
    })
    .await;
    set_state(&st.pool, &peer.id, "down").await;
}

fn send_refs(out: &tokio::sync::mpsc::UnboundedSender<String>, refs: &[Value]) {
    let f = frame("refs", json!({"sessions": refs}));
    let _ = out.send(serde_json::to_string(&f).unwrap());
}

fn hub_label() -> String {
    std::env::var("PI_HUB_MACHINE").unwrap_or_else(|_| "hub".to_string())
}

// ---------------------------------------------------------------------------
// dial side
// ---------------------------------------------------------------------------

pub fn spawn_manager(st: AppState) {
    let st2 = st.clone();
    tokio::spawn(async move {
        // Idle cost is one indexed query per tick. "Dormant" means no links
        // are dialed and no frames move - not "the task is absent" - so a
        // pairing created at runtime comes up without restarting the hub.
        let mut alive: HashMap<String, tokio::task::JoinHandle<()>> = HashMap::new();
        let mut ticker = tokio::time::interval(std::time::Duration::from_secs(2));
        loop {
            ticker.tick().await;
            let rows: Vec<PeerTuple> = sqlx::query_as(&format!(
                "{PEER_COLS} WHERE direction = 'dial' AND state <> 'disabled'"
            ))
            .fetch_all(&st2.pool)
            .await
            .unwrap_or_default();
            for t in rows {
                let peer = row_to_peer(t);
                let id = peer.id.clone();
                if !alive.contains_key(&id) {
                    let st = st2.clone();
                    let h = tokio::spawn(async move { dial_loop(st, peer).await });
                    alive.insert(id, h);
                }
            }
            alive.retain(|_, h| !h.is_finished());
        }
    });
}

async fn dial_loop(st: AppState, snapshot: PeerRow) {
    let mut delay = 1u64;
    loop {
        let Some(peer) = load_peer(&st.pool, &snapshot.id).await else { return };
        if peer.state == "disabled" {
            return;
        }
        let Some(endpoint) = peer.endpoint.clone() else { return };
        let Some(secret) = dial_secret(&st.pool, &peer.id).await else {
            tracing::warn!(peer = %peer.id, "dial peer without secret; refusing");
            return;
        };
        set_state(&st.pool, &peer.id, "connecting").await;
        match connect(&ws_url(&endpoint), &secret, PEER_MAX_FRAME).await {
            Ok(ws) => {
                let label = peer.label.clone();
                tracing::info!(peer = %label, "peer link up");
                delay = 2;
                run_link(st.clone(), peer, Skt::Dialed(ws)).await;
                tracing::info!(peer = %label, "peer link closed");
            }
            Err(e) => {
                tracing::debug!(peer = %peer.label, error = %e, "peer dial failed");
                set_state(&st.pool, &peer.id, "down").await;
            }
        }
        tokio::time::sleep(std::time::Duration::from_secs(delay)).await;
        delay = (delay * 2).min(60);
    }
}

pub async fn load_peer(pool: &SqlitePool, id: &str) -> Option<PeerRow> {
    sqlx::query_as::<_, PeerTuple>(&format!("{PEER_COLS} WHERE id = ?1"))
        .bind(id)
        .fetch_optional(pool)
        .await
        .ok()
        .flatten()
        .map(row_to_peer)
}

async fn dial_secret(pool: &SqlitePool, id: &str) -> Option<String> {
    sqlx::query_scalar::<_, Option<String>>("SELECT token_secret FROM peers WHERE id = ?1")
        .bind(id)
        .fetch_optional(pool)
        .await
        .ok()
        .flatten()
        .flatten()
}

fn ws_url(endpoint: &str) -> String {
    let base = endpoint
        .replace("https://", "wss://")
        .replace("http://", "ws://")
        .trim_end_matches('/')
        .to_string();
    format!("{base}/api/v1/peer/ws")
}

async fn connect(
    url: &str,
    secret: &str,
    max_message_bytes: usize,
) -> Result<TtStream, Box<dyn std::error::Error + Send + Sync>> {
    let full = format!("{url}?auth={}", pct(secret));
    let mut cfg = tokio_tungstenite::tungstenite::protocol::WebSocketConfig::default();
    cfg.max_message_size = Some(max_message_bytes);
    let (ws, _) = tokio_tungstenite::connect_async_with_config(&full, Some(cfg), false).await?;
    Ok(ws)
}

fn pct(s: &str) -> String {
    s.bytes()
        .map(|b| match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                (b as char).to_string()
            }
            _ => format!("%{b:02X}"),
        })
        .collect()
}
