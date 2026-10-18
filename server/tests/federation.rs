//! Federation contract suite (docs/federation-design.md test matrix, #80).
//! Two full hubs in one process, paired the way real hubs pair: accept-side
//! secret minted on A, pasted into B's dial row. Names:
//!   f_*     = the federation rule being established
//!   bugNN_* = incident locks (federation incidents will be named here)

use futures_util::{SinkExt, StreamExt};
use serde_json::{Value, json};
use tokio::net::TcpListener;
use tokio_tungstenite::connect_async;
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;

type Ws = tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>>;

// ------------------------------------------------------------------ fixture

#[derive(Clone, Default)]
struct Jar {
    session: Option<String>,
    csrf: Option<String>,
}
impl Jar {
    fn from_resp(set_cookie: &[String]) -> Jar {
        let mut j = Jar::default();
        for c in set_cookie {
            let pair = c.split(';').next().unwrap_or("").to_string();
            if let Some(v) = pair.strip_prefix("hub_session=") {
                j.session = Some(v.to_string());
            }
            if let Some(v) = pair.strip_prefix("hub_csrf=") {
                j.csrf = Some(v.to_string());
            }
        }
        j
    }
    fn header(&self) -> Option<String> {
        self.session.as_ref().map(|s| {
            format!("hub_session={s}; hub_csrf={}", self.csrf.clone().unwrap_or_default())
        })
    }
}

async fn raw_req(
    base: &str,
    method: &str,
    path: &str,
    body: Option<Value>,
    jar: Option<&Jar>,
) -> (u16, Value, Vec<String>) {
    use axum::body::Body;
    use hyper::client::conn::http1::handshake;
    use hyper_util::rt::TokioIo;
    use tokio::net::TcpStream;
    let addr = base.strip_prefix("http://").unwrap();
    let stream = TcpStream::connect(addr).await.unwrap();
    let io = TokioIo::new(stream);
    let (mut sender, conn) = handshake(io).await.unwrap();
    tokio::spawn(async move { let _ = conn.await; });
    let mut b = hyper::Request::builder().method(method).uri(path);
    if body.is_some() { b = b.header("content-type", "application/json"); }
    if let Some(j) = jar {
        if let Some(h) = j.header() { b = b.header("cookie", h); }
        if let Some(c) = j.csrf.clone() { b = b.header("x-csrf-token", c); }
    }
    let payload = body.map(|v| v.to_string()).unwrap_or_default();
    let resp = sender.send_request(b.body(Body::from(payload)).unwrap()).await.unwrap();
    let status = resp.status().as_u16();
    let set_cookie = resp
        .headers()
        .get_all("set-cookie")
        .iter()
        .map(|v| v.to_str().unwrap().to_string())
        .collect();
    let bytes = http_body_util::BodyExt::collect(resp.into_body()).await.unwrap().to_bytes();
    (status, serde_json::from_slice(&bytes).unwrap_or(Value::Null), set_cookie)
}

async fn req(base: &str, method: &str, path: &str, body: Option<Value>, jar: Option<&Jar>) -> (u16, Value) {
    let (s, v, _) = raw_req(base, method, path, body, jar).await;
    (s, v)
}

struct Hub {
    base: String,
    root: Jar,
    st: pi_hub_server::AppState,
    server: tokio::task::JoinHandle<()>,
}

async fn hub() -> Hub {
    let _ = tracing_subscriber::fmt()
        .with_max_level(tracing::Level::DEBUG)
        .with_test_writer()
        .try_init();
    let dir = std::env::temp_dir().join(format!("pihub-fed-{}", uuidish()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    let db = dir.join("hub.db");
    let cfg = pi_hub_server::Config {
        web_dist_path: std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../web/dist"),
        database_url: format!("sqlite://{}?mode=rwc", db.display()),
        bind: "127.0.0.1:0".into(),
        cookie_secure: false,
        max_conn: 1,
        heartbeat_interval_ms: 15_000,
        dispatch_tick_secs: 15,
        backup_interval_secs: 0,
        ..Default::default()
    };
    let st = pi_hub_server::AppState::build(cfg).await.unwrap();
    st.spawn_background();
    let app = pi_hub_server::router(st.clone())
        .into_make_service_with_connect_info::<std::net::SocketAddr>();
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap(); });
    let base = format!("http://{addr}");
    let (s, _, _) = raw_req(&base, "POST", "/api/v1/init", Some(json!({"username":"root","email":"r@t.l","password":"R00t-Pass!"})), None).await;
    assert!(s == 201 || s == 409);
    let (s, _, c) = raw_req(&base, "POST", "/api/v1/login", Some(json!({"identifier":"root","password":"R00t-Pass!"})), None).await;
    assert_eq!(s, 200);
    Hub { base, root: Jar::from_resp(&c), st, server }
}

fn uuidish() -> u64 {
    use std::time::{SystemTime, UNIX_EPOCH};
    SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos() as u64
        ^ ((std::process::id() as u64) << 17)
}

async fn machine_token(h: &Hub) -> String {
    let (s, v) = req(&h.base, "POST", "/api/v1/tokens", Some(json!({"label":"t"})), Some(&h.root)).await;
    assert_eq!(s, 201);
    v["token"].as_str().unwrap().to_string()
}

async fn agent_ws(base: &str, token: &str) -> Ws {
    let url = format!("{base}/api/v1/agent/ws").replace("http://", "ws://");
    let mut r = url.into_client_request().unwrap();
    r.headers_mut().insert("authorization", format!("Bearer {token}").parse().unwrap());
    let (ws, _) = connect_async(r).await.expect("agent ws");
    ws
}

async fn hello_chain(ws: &mut Ws, rt: &str, native: &str) {
    ws.send(Message::Text(
        json!({
            "v":1,"type":"hello","runtime_id":rt,"machine_name":"box","pi_version":"t",
            "extension_version":"t","capabilities":[],"last_seq":0,
            "active_session":{"native_id":native,"name":"fed","cwd":"/w"},
            "chain":[{"native_id":native,"tip":null,"entry_count":0}]
        })
        .to_string()
        .into(),
    ))
    .await
    .unwrap();
    for _ in 0..15 {
        let t = tokio::time::timeout(std::time::Duration::from_secs(5), ws.next())
            .await
            .unwrap()
            .unwrap()
            .unwrap();
        if let Message::Text(t) = t {
            let v: Value = serde_json::from_str(&t).unwrap();
            if v["type"] == "hello.ok" {
                return;
            }
        }
    }
    panic!("no hello.ok");
}

/// Fresh-install optimistic reinit push: one chain entry, acked.
async fn push_entry(ws: &mut Ws, rt: &str, native: &str, entry: &str, text: &str) {
    ws.send(Message::Text(
        json!({
            "v":1,"type":"chain.push","runtime_id":rt,"native_id":native,
            "base": null,
            "entries":[{
                "entry_id": entry, "parent_id": null, "kind": "message.end",
                "payload": {"message": {"role":"user","content":[{"type":"text","text":text}],
                              "timestamp": 1u64, "stopReason": null}}
            }]
        })
        .to_string()
        .into(),
    ))
    .await
    .unwrap();
    for _ in 0..15 {
        let t = tokio::time::timeout(std::time::Duration::from_secs(5), ws.next())
            .await
            .unwrap()
            .unwrap()
            .unwrap();
        if let Message::Text(t) = t {
            let v: Value = serde_json::from_str(&t).unwrap();
            if v["type"] == "chain.ack" {
                assert_eq!(v["applied"].as_i64(), Some(1), "chain entry must apply");
                return;
            }
            if v["type"] == "chain.reject" {
                panic!("chain.reject: {v}");
            }
        }
    }
    panic!("no chain.ack");
}

async fn send_gauge(ws: &mut Ws, rt: &str, native: &str, stamp: i64, busy: bool) {
    ws.send(Message::Text(
        json!({"v":1,"type":"gauge","runtime_id":rt,"session":{"native_id":native},
               "key":"busy","stamp":stamp,"payload":{"busy":busy,"stamp":stamp}})
            .to_string()
            .into(),
    ))
    .await
    .unwrap();
    tokio::time::sleep(std::time::Duration::from_millis(150)).await;
}

async fn pair(a: &Hub, b: &Hub) -> String {
    let (_id, secret) =
        pi_hub_server::peers::create_peer(&a.st.pool, 1, "b-hub", "accept", None, None)
            .await
            .unwrap();
    let (_id2, _) =
        pi_hub_server::peers::create_peer(&b.st.pool, 1, "a-hub", "dial", Some(&a.base), Some(&secret))
            .await
            .unwrap();
    secret
}

async fn replica(b: &Hub, native: &str, secs: u64) -> Value {
    for _ in 0..(secs * 4) {
        let (s, v) = req(&b.base, "GET", "/api/v1/sessions", None, Some(&b.root)).await;
        assert_eq!(s, 200);
        if let Some(sess) = v["sessions"]
            .as_array()
            .unwrap()
            .iter()
            .find(|x| x["native_id"] == json!(native))
        {
            return sess.clone();
        }
        tokio::time::sleep(std::time::Duration::from_millis(250)).await;
    }
    panic!("replica {native} never appeared on B");
}

// ------------------------------------------------------------------ matrix

/// Rule: replication appears + content flows + gauges are LWW + one writer.
#[tokio::test]
async fn f_replicates_content_and_busy_is_lww() {
    let a = hub().await;
    let b = hub().await;
    let tok = machine_token(&a).await;
    let mut ws = agent_ws(&a.base, &tok).await;
    hello_chain(&mut ws, "rtA", "n1").await;
    push_entry(&mut ws, "rtA", "n1", "e1", "federated hello").await;
    send_gauge(&mut ws, "rtA", "n1", 100, true).await;

    pair(&a, &b).await;
    let sess = replica(&b, "n1", 20).await;
    assert!(!sess["origin_hub_id"].as_str().unwrap().is_empty(), "replica must carry origin");
    assert_eq!(sess["origin_label"].as_str(), Some("a-hub"));
    assert_eq!(sess["origin_reachable"].as_bool(), Some(true));
    let sid = sess["id"].as_str().unwrap();
    let (s, ev) = req(&b.base, "GET", &format!("/api/v1/sessions/{sid}/events"), None, Some(&b.root)).await;
    assert_eq!(s, 200);
    let txt = ev.to_string();
    assert!(txt.contains("federated hello"), "content must replicate: {txt}");

    // gauges: newer stamp wins regardless of arrival; stale never overwrites
    // (poll up to true first: the row may list before its gauge frame lands)
    for _ in 0..40 {
        if replica(&b, "n1", 1).await["busy"].as_bool() == Some(true) {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(250)).await;
    }
    send_gauge(&mut ws, "rtA", "n1", 90, false).await; // stale: must NOT win
    tokio::time::sleep(std::time::Duration::from_millis(700)).await;
    let sess = replica(&b, "n1", 5).await;
    assert_eq!(sess["busy"].as_bool(), Some(true), "stale gauge must not flip busy");
    send_gauge(&mut ws, "rtA", "n1", 200, false).await; // fresh: wins
    for _ in 0..40 {
        let sess = replica(&b, "n1", 1).await;
        if sess["busy"].as_bool() == Some(false) {
            return;
        }
        tokio::time::sleep(std::time::Duration::from_millis(250)).await;
    }
    panic!("fresh gauge never replicated");
}

/// bug80d: a push frame assembled from several legal client entries must
/// cross the link. The tungstenite 64KB default closed the socket on every
/// real-world bulk push (hundreds of entries per chunk) while every
/// small-entry test stayed green. Individual client frames stay under
/// max_event_bytes - it is the SERVER-assembled chunk that blew the limit.
#[tokio::test]
async fn bug80d_big_entries_cross_the_link() {
    let a = hub().await;
    let b = hub().await;
    let tok = machine_token(&a).await;
    let mut ws = agent_ws(&a.base, &tok).await;
    hello_chain(&mut ws, "rtBig", "nBig").await;
    // three entries, each a legal single client frame (~60KB < 64KB),
    // chained; the hub will pack them into ONE ~180KB peer push frame
    let mut parent: Option<String> = None;
    for i in 0..3u8 {
        let big = format!("{}y{}", i, "z".repeat(60_000));
        let entry = format!("big{i}");
        ws.send(Message::Text(
            json!({
                "v":1,"type":"chain.push","runtime_id":"rtBig","native_id":"nBig",
                "base": parent,
                "entries":[{
                    "entry_id": entry, "parent_id": parent, "kind": "tool.end",
                    "payload": {"toolCallId":format!("tc{i}"),"toolName":"bash",
                                "args":{"command": big},
                                "result":{"content":[{"type":"text","text":"ok"}], "isError": false}}
                }]
            })
            .to_string()
            .into(),
        ))
        .await
        .unwrap();
        let mut done = false;
        for _ in 0..15 {
            let Some(Ok(Message::Text(t))) = ws.next().await else { break };
            let v: Value = serde_json::from_str(&t).unwrap();
            if v["type"] == "chain.ack" {
                assert_eq!(v["applied"].as_i64(), Some(1), "entry {i} must apply");
                done = true;
                break;
            }
            if v["type"] == "chain.reject" {
                panic!("chain.reject: {v}");
            }
        }
        assert!(done, "no ack for entry {i}");
        parent = Some(entry);
    }
    pair(&a, &b).await;
    let sess = replica(&b, "nBig", 30).await;
    let sid = sess["id"].as_str().unwrap();
    for _ in 0..60 {
        let (s, ev) =
            req(&b.base, "GET", &format!("/api/v1/sessions/{sid}/events"), None, Some(&b.root)).await;
        assert_eq!(s, 200);
        if ev.to_string().contains("0yzzz") {
            return;
        }
        tokio::time::sleep(std::time::Duration::from_millis(300)).await;
    }
    panic!("bulk push never replicated (peer frame-size class bug)");
}

/// Rule: replicas are invisible to the machine-agent path; upsert refuses them.
#[tokio::test]
async fn f_one_writer_guard_blocks_agent_writes() {
    let h = hub().await;
    // a peer row for a hub that exists only in our imagination
    sqlx::query(
        "INSERT INTO peers (id, hub_id, label, direction, endpoint, token_hash, owner_user)
         VALUES ('ph_x', 'hub_imagined', 'ghost', 'accept', NULL, 'deadbeef', 1)",
    )
    .execute(&h.st.pool)
    .await
    .unwrap();
    let peer = pi_hub_server::peers::load_peer(&h.st.pool, "ph_x").await.unwrap();
    let inst = pi_hub_server::peers::peer_installation(&h.st, &peer).await.unwrap();

    // session_for_native: a machine agent on that installation must not resolve it
    let meta = pi_hub_server::model::SessionMetaIn {
        native_id: Some("replicated_native".to_string()),
        path: None,
        name: Some("ghost".into()),
        cwd: None,
        model: None,
        thinking_level: None,
        context_used: None,
        context_max: None,
    };
    // pre-create the replica row exactly the way the peer link would
    sqlx::query(
        "INSERT INTO sessions (id, installation_id, owner_user_id, native_id, origin_hub_id)
         VALUES ('ss_rep', ?1, 1, 'replicated_native', 'hub_imagined')",
    )
    .bind(&inst)
    .execute(&h.st.pool)
    .await
    .unwrap();

    let found =
        pi_hub_server::ws_agent::session_for_native(&h.st, &inst, "replicated_native").await;
    assert!(found.is_none(), "agent path must not resolve replica sessions");

    let up = pi_hub_server::events::upsert_session(&h.st.pool, &inst, 1, "rt_ghost", &meta, true).await;
    assert!(up.is_err(), "upsert must refuse to write a replica");
}

/// Loop rule: refs only ever advertise owned sessions.
#[tokio::test]
async fn f_refs_exclude_replicas() {
    let h = hub().await;
    sqlx::query(
        "INSERT INTO peers (id, hub_id, label, direction, token_hash, owner_user)
         VALUES ('ph_y', 'hub_upstream', 'up', 'accept', 'aa', 1)",
    )
    .execute(&h.st.pool)
    .await
    .unwrap();
    sqlx::query("INSERT INTO installations (id, user_id, machine_name) VALUES ('inst_local', 1, 'local')")
        .execute(&h.st.pool)
        .await
        .unwrap();
    let meta = pi_hub_server::model::SessionMetaIn {
        native_id: Some("owned_native".to_string()),
        path: None,
        name: Some("mine".into()),
        cwd: None,
        model: None,
        thinking_level: None,
        context_used: None,
        context_max: None,
    };
    pi_hub_server::events::upsert_session(&h.st.pool, "inst_local", 1, "rt1", &meta, false)
        .await
        .unwrap();
    sqlx::query("INSERT INTO installations (id, user_id, machine_name) VALUES ('inst_peer_x', 1, 'peer')")
        .execute(&h.st.pool)
        .await
        .unwrap();
    sqlx::query(
        "INSERT INTO sessions (id, installation_id, owner_user_id, native_id, origin_hub_id)
         VALUES ('ss_rep2', 'inst_peer_x', 1, 'inbound_native', 'hub_upstream')",
    )
    .execute(&h.st.pool)
    .await
    .unwrap();
    let refs = pi_hub_server::peers::owned_refs(&h.st.pool, None).await;
    let natives: Vec<&str> =
        refs.iter().filter_map(|r| r["native_id"].as_str()).collect();
    assert!(natives.contains(&"owned_native"));
    assert!(!natives.contains(&"inbound_native"), "replica must never be re-served");
}

/// Rule: the accept side is auth-gated, and identity mismatches kill the link.
#[tokio::test]
async fn f_auth_and_self_link_rejected() {
    let a = hub().await;
    let (_id, secret) =
        pi_hub_server::peers::create_peer(&a.st.pool, 1, "someone", "accept", None, None)
            .await
            .unwrap();

    // wrong secret: WS handshake itself must fail (401)
    let bad = format!("{}/api/v1/peer/ws?auth=phpeer_forged", a.base.replace("http://", "ws://"));
    let r = bad.into_client_request().unwrap();
    let err = connect_async(r).await.expect_err("bad secret must not upgrade");
    assert!(err.to_string().contains("401"), "expected 401, got: {err}");

    // self-link: a hub that dials ITSELF (misconfigured paste) must not bind
    let (_id2, _) = pi_hub_server::peers::create_peer(
        &a.st.pool,
        1,
        "myself?!",
        "dial",
        Some(&a.base),
        Some(&secret),
    )
    .await
    .unwrap();
    // the link comes up, hello reveals the self identity, and it must fall
    for _ in 0..40 {
        let st: Option<String> = sqlx::query_scalar("SELECT state FROM peers WHERE id = 'ph_myself'")
            .fetch_optional(&a.st.pool)
            .await
            .unwrap_or(None);
        let _ = st;
        let row: Option<(String, Option<String>)> = sqlx::query_as(
            "SELECT state, hub_id FROM peers WHERE label = 'myself?!'",
        )
        .fetch_optional(&a.st.pool)
        .await
        .unwrap();
        if let Some((state, hub_id)) = row {
            if state == "down" {
                assert!(hub_id.is_none(), "self-link must never bind hub_id");
                return;
            }
        }
        tokio::time::sleep(std::time::Duration::from_millis(300)).await;
    }
    panic!("self-link never got rejected (state should be down, hub_id unbound)");
}

/// bug80c: a hub restart must not keep claiming a live link. Stale 'up'
/// rows used to 409 the reconnecting peer forever at the HTTP door.
#[tokio::test]
async fn bug80c_stale_link_state_swept_at_boot() {
    let dir = std::env::temp_dir().join(format!("pihub-fedb-{}", uuidish()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    let url = format!("sqlite://{}/hub.db?mode=rwc", dir.display());
    let mk = || pi_hub_server::Config {
        web_dist_path: std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../web/dist"),
        database_url: url.clone(),
        bind: "127.0.0.1:0".into(),
        cookie_secure: false,
        max_conn: 1,
        heartbeat_interval_ms: 15_000,
        dispatch_tick_secs: 15,
        backup_interval_secs: 0,
        ..Default::default()
    };
    let st = pi_hub_server::AppState::build(mk()).await.unwrap();
    sqlx::query(
        "INSERT INTO users (id, username, email, password_hash, role)
         VALUES (1, 'r', 'r@t.l', 'x', 'admin')",
    )
    .execute(&st.pool)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO peers (id, label, direction, token_hash, owner_user, state)
         VALUES ('phs', 'x', 'dial', 'aa', 1, 'up')",
    )
    .execute(&st.pool)
    .await
    .unwrap();
    drop(st);
    let st2 = pi_hub_server::AppState::build(mk()).await.unwrap();
    let state: String =
        sqlx::query_scalar("SELECT state FROM peers WHERE id = 'phs'")
            .fetch_one(&st2.pool)
            .await
            .unwrap();
    assert_eq!(state, "down", "restart must not pretend a dead link is live");
}

/// bug80b: pairing the same two hubs in BOTH directions (a cautious
/// user's "just in case") must converge to ONE live link per pair, bind
/// the REMOTE id (never our own), and leave no zombie binding.
#[tokio::test]
async fn bug80b_double_pairing_binds_the_right_rows() {
    let a = hub().await;
    let b = hub().await;
    // A accepts (secret S1) AND dials (paste B's S2); B accepts (S2) AND
    // dials (paste A's S1) - the shape a cautious user pairs both ways.
    let (_, s1) = pi_hub_server::peers::create_peer(&a.st.pool, 1, "b1", "accept", None, None)
        .await
        .unwrap();
    let (_, s2) = pi_hub_server::peers::create_peer(&b.st.pool, 1, "a1", "accept", None, None)
        .await
        .unwrap();
    pi_hub_server::peers::create_peer(&a.st.pool, 1, "b2", "dial", Some(&b.base), Some(&s2))
        .await
        .unwrap();
    pi_hub_server::peers::create_peer(&b.st.pool, 1, "a2", "dial", Some(&a.base), Some(&s1))
        .await
        .unwrap();
    // let the pair settle (one link wins; the loser flaps on backoff, which
    // is honest: the user's double pairing is a config mistake, visible in
    // peer state - but it must not duplicate bindings or wedge anything)
    tokio::time::sleep(std::time::Duration::from_secs(8)).await;
    async fn rows(h: &Hub) -> Vec<(String, Option<String>)> {
        sqlx::query_as::<_, (String, Option<String>)>(
            "SELECT label, hub_id FROM peers ORDER BY id",
        )
        .fetch_all(&h.st.pool)
        .await
        .unwrap()
    }
    let ra = rows(&a).await;
    let rb = rows(&b).await;
    let bound_a: Vec<&String> = ra.iter().filter_map(|(_, h)| h.as_ref()).collect();
    let bound_b: Vec<&String> = rb.iter().filter_map(|(_, h)| h.as_ref()).collect();
    assert_eq!(bound_a.len(), 1, "A must hold exactly one binding: {ra:?}");
    assert_eq!(bound_b.len(), 1, "B must hold exactly one binding: {rb:?}");
    assert_eq!(bound_a[0], &b.st.hub_id, "A must bind B's id, never its own");
    assert_eq!(bound_b[0], &a.st.hub_id, "B must bind A's id, never its own");
    // and neither hub is wedged by the refused link
    assert_eq!(req(&a.base, "GET", "/readyz", None, None).await.0, 200);
    assert_eq!(req(&b.base, "GET", "/readyz", None, None).await.0, 200);
}

/// Honesty rule: when the link is not up, replicas report unreachable so
/// the browser can gray them out instead of promising live control.
#[tokio::test]
async fn f_gray_when_link_down() {
    let a = hub().await;
    let b = hub().await;
    let tok = machine_token(&a).await;
    let mut ws = agent_ws(&a.base, &tok).await;
    hello_chain(&mut ws, "rtA", "n2").await;
    push_entry(&mut ws, "rtA", "n2", "e1", "gray me").await;
    // B dials a throwaway relay that pipes bytes to A; killing the relay
    // kills both socket ends for real (aborting axum::serve alone leaves
    // already-accepted connections running as detached tasks - learned the
    // hard way: fake loss only tests the fake).
    let a_addr = a.base.strip_prefix("http://").unwrap().to_string();
    let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let relay_port = l.local_addr().unwrap().port();
    let relay = tokio::spawn(async move {
        if let Ok((mut ca, _)) = l.accept().await {
            if let Ok(mut cb) = tokio::net::TcpStream::connect(&a_addr).await {
                let _ = tokio::io::copy_bidirectional(&mut ca, &mut cb).await;
            }
        }
    });
    let (_id, secret) =
        pi_hub_server::peers::create_peer(&a.st.pool, 1, "b-hub", "accept", None, None)
            .await
            .unwrap();
    pi_hub_server::peers::create_peer(
        &b.st.pool,
        1,
        "a-hub",
        "dial",
        Some(&format!("http://127.0.0.1:{relay_port}")),
        Some(&secret),
    )
    .await
    .unwrap();
    let sess = replica(&b, "n2", 20).await;
    assert_eq!(sess["origin_reachable"].as_bool(), Some(true));

    // true link loss via killable relay (see pair_relayed below)
    a.server.abort();
    relay.abort();
    let sid = sess["id"].as_str().unwrap();
    for _ in 0..60 {
        let (s, v) = req(&b.base, "GET", &format!("/api/v1/sessions/{sid}"), None, Some(&b.root)).await;
        assert_eq!(s, 200);
        if v["session"]["origin_reachable"].as_bool() == Some(false) {
            return;
        }
        tokio::time::sleep(std::time::Duration::from_millis(250)).await;
    }
    panic!("replica must report origin_reachable=false when the link is dead");
}
