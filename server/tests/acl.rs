//! Cross-user isolation, admin privilege boundary, revocation, and offline
//! queue durability (spec §16.1). Same harness style as e2e.rs.

use std::net::SocketAddr;
use std::time::Duration;

use futures_util::SinkExt;
use serde_json::{json, Value};
use tokio::net::TcpListener;
use tokio_tungstenite::connect_async;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::Message;

// ------------------------------------------------------------------ harness

async fn spawn() -> String {
    let dir = std::env::temp_dir().join(format!("pihub-acl-{}", uuidish()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    let cfg = pi_hub_server::Config {
        web_dist_path: std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../web/dist"),
        database_url: format!("sqlite://{}/hub.db?mode=rwc", dir.display()),
        bind: "127.0.0.1:0".into(),
        cookie_secure: false,
        max_conn: 1,
        heartbeat_interval_ms: 15_000,
        dispatch_tick_secs: 15,
        backup_interval_secs: 0,
        ..Default::default()
    };
    let state = pi_hub_server::AppState::build(cfg).await.unwrap();
    state.spawn_background();
    let app = pi_hub_server::router(state.clone()).into_make_service_with_connect_info::<SocketAddr>();
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move { axum::serve(listener, app).await.unwrap(); });
    format!("http://{addr}")
}

fn uuidish() -> u64 {
    use std::time::{SystemTime, UNIX_EPOCH};
    SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos() as u64 ^ (std::process::id() as u64)
}

#[derive(Clone, Default)]
struct Jar { session: Option<String>, csrf: Option<String> }
impl Jar {
    fn from_resp(set_cookie: &[String]) -> Jar {
        let mut j = Jar::default();
        for c in set_cookie {
            let pair = c.split(';').next().unwrap_or("").to_string();
            if let Some(v) = pair.strip_prefix("hub_session=") { j.session = Some(v.to_string()); }
            if let Some(v) = pair.strip_prefix("hub_csrf=") { j.csrf = Some(v.to_string()); }
        }
        j
    }
    fn header(&self) -> Option<String> {
        self.session.as_ref().map(|s| format!("hub_session={s}; hub_csrf={}", self.csrf.clone().unwrap_or_default()))
    }
    fn csrf(&self) -> Option<String> { self.csrf.clone() }
}

async fn req(base: &str, method: &str, path: &str, body: Option<Value>, jar: Option<&Jar>, bearer: Option<&str>) -> (u16, Value) {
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
        if let Some(h) = j.header() {
            b = b.header("cookie", h);
        }
        if let Some(c) = j.csrf() {
            b = b.header("x-csrf-token", c);
        }
    }
    if let Some(t) = bearer { b = b.header("authorization", format!("Bearer {t}")); }
    let payload = body.map(|v| v.to_string()).unwrap_or_default();
    let resp = sender.send_request(b.body(Body::from(payload)).unwrap()).await.unwrap();
    let status = resp.status().as_u16();
    let bytes = http_body_util::BodyExt::collect(resp.into_body()).await.unwrap().to_bytes();
    (status, serde_json::from_slice(&bytes).unwrap_or(Value::Null))
}

async fn req_c(base: &str, method: &str, path: &str, body: Option<Value>) -> (u16, Value, Vec<String>) {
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
    let payload = body.map(|v| v.to_string()).unwrap_or_default();
    let resp = sender.send_request(b.body(Body::from(payload)).unwrap()).await.unwrap();
    let status = resp.status().as_u16();
    let set_cookie = resp.headers().get_all("set-cookie").iter().map(|v| v.to_str().unwrap().to_string()).collect();
    let bytes = http_body_util::BodyExt::collect(resp.into_body()).await.unwrap().to_bytes();
    (status, serde_json::from_slice(&bytes).unwrap_or(Value::Null), set_cookie)
}

async fn login(base: &str, user: &str, pass: &str) -> Jar {
    let (s, _, c) = req_c(base, "POST", "/api/v1/login", Some(json!({"identifier": user, "password": pass}))).await;
    assert_eq!(s, 200, "login {user}");
    Jar::from_resp(&c)
}

type Ws = tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>>;

async fn agent_ws(base: &str, token: &str) -> Ws {
    let url = format!("{base}/api/v1/agent/ws").replace("http://", "ws://");
    let mut r = url.into_client_request().unwrap();
    r.headers_mut().insert("authorization", format!("Bearer {token}").parse().unwrap());
    let (ws, _) = connect_async(r).await.expect("agent ws");
    ws
}

async fn hello_ok(ws: &mut Ws, runtime_id: &str, native_id: &str) {
    ws.send(Message::Text(json!({
        "v":1,"type":"hello","runtime_id":runtime_id,"machine_name":"box","pi_version":"t",
        "capabilities":["prompt"],"last_seq":0,
        "active_session":{"native_id":native_id,"name":"n","cwd":"/w"}
    }).to_string().into())).await.unwrap();
    for _ in 0..15 {
        match tokio::time::timeout(Duration::from_secs(5), futures_util::StreamExt::next(ws)).await {
            Ok(Some(Ok(Message::Text(t)))) => {
                let v: Value = serde_json::from_str(&t).unwrap();
                if v["type"] == "hello.ok" { return; }
            }
            _ => break,
        }
    }
    panic!("no hello.ok");
}

/// Next text frame within a budget, as JSON.
async fn next_json(ws: &mut Ws, budget: Duration) -> Option<Value> {
    for _ in 0..20 {
        match tokio::time::timeout(budget, futures_util::StreamExt::next(ws)).await {
            Ok(Some(Ok(Message::Text(t)))) => {
                if let Ok(v) = serde_json::from_str::<Value>(t.as_str()) { return Some(v); }
            }
            _ => return None,
        }
    }
    None
}

// -------------------------------------------------------------------- tests

#[tokio::test]
async fn users_cannot_see_or_control_each_others_sessions() {
    let base = spawn().await;
    let (s, _, _c) = req_c(&base, "POST", "/api/v1/init", Some(json!({"username":"root","email":"root@t.l","password":"R00t-Pass!"}))).await;
    assert!(s == 201 || s == 409);
    let root = login(&base, "root", "R00t-Pass!").await;

    for name in ["alice", "bob"] {
        let (s, _) = req(&base, "POST", "/api/v1/users", Some(json!({"username":name,"email":format!("{name}@t.l"),"password":"Us3r-Pass!","role":"user"})), Some(&root), None).await;
        assert_eq!(s, 201, "create {name}");
    }
    let alice = login(&base, "alice", "Us3r-Pass!").await;
    let bob = login(&base, "bob", "Us3r-Pass!").await;

    // alice connects an agent and sends a canonical event
    let (_, tok, _) = req_c0(&base, "POST", "/api/v1/tokens", Some(json!({"label":"a"})), &alice).await;
    let token = tok["token"].as_str().unwrap().to_string();
    let mut ws = agent_ws(&base, &token).await;
    hello_ok(&mut ws, "rt_alice_1", "alice-native").await;
    ws.send(Message::Text(json!({"v":1,"type":"event","runtime_id":"rt_alice_1","seq":1,
        "event":{"kind":"message.end","class":"canonical","message_id":"a1","role":"assistant","text":"alice secret"}}).to_string().into())).await.unwrap();
    // wait for its ack before dropping
    for _ in 0..15 {
        if let Some(v) = next_json(&mut ws, Duration::from_secs(5)).await {
            if v["type"] == "event.ack" { break; }
        } else { break; }
    }
    let _ = ws.close(None).await;

    // alice sees her session
    let (s, mine) = req(&base, "GET", "/api/v1/sessions", None, Some(&alice), None).await;
    assert_eq!(s, 200);
    assert_eq!(mine["sessions"].as_array().map(Vec::len), Some(1), "{mine:?}");
    let ss = mine["sessions"][0]["id"].as_str().unwrap().to_string();

    // bob sees nothing and cannot read or control alice's session
    let (_, theirs) = req(&base, "GET", "/api/v1/sessions", None, Some(&bob), None).await;
    assert_eq!(theirs["sessions"].as_array().map(Vec::len), Some(0));
    for (m, p, b) in [
        ("GET", format!("/api/v1/sessions/{ss}"), None),
        ("GET", format!("/api/v1/sessions/{ss}/events"), None),
        ("POST", format!("/api/v1/sessions/{ss}/commands"), Some(json!({"kind":"prompt","payload":{"text":"hi"}}))),
    ] {
        let (st, _) = req(&base, m, &p, b, Some(&bob), None).await;
        assert!(st == 403 || st == 404, "bob {m} {p}: {st}");
    }

    // admin manages accounts but cannot read conversations (spec §4.1)
    let (s, users) = req(&base, "GET", "/api/v1/users", None, Some(&root), None).await;
    assert_eq!(s, 200);
    assert!(users["users"].as_array().map(Vec::len) == Some(3));
    let (_, sess) = req(&base, "GET", "/api/v1/sessions", None, Some(&root), None).await;
    assert_eq!(sess["sessions"].as_array().map(Vec::len), Some(0), "admin must not list user sessions");
    let (st, _) = req(&base, "GET", &format!("/api/v1/sessions/{ss}/events"), None, Some(&root), None).await;
    assert!(st == 403 || st == 404, "admin reading events: {st}");
}

/// POST returning JSON *and* cookies helper (for token creation on behalf of a user).
async fn req_c0(base: &str, method: &str, path: &str, body: Option<Value>, jar: &Jar) -> (u16, Value, Vec<String>) {
    let (s, v) = req(base, method, path, body, Some(jar), None).await;
    (s, v, Vec::new())
}

#[tokio::test]
async fn revoked_token_blocks_reconnect() {
    let base = spawn().await;
    req_c(&base, "POST", "/api/v1/init", Some(json!({"username":"root","email":"root@t.l","password":"R00t-Pass!"}))).await;
    let root = login(&base, "root", "R00t-Pass!").await;
    req(&base, "POST", "/api/v1/users", Some(json!({"username":"carol","email":"c@t.l","password":"Us3r-Pass!","role":"user"})), Some(&root), None).await;
    let carol = login(&base, "carol", "Us3r-Pass!").await;
    let (_, t) = req(&base, "POST", "/api/v1/tokens", Some(json!({"label":"c"})), Some(&carol), None).await;
    let token = t["token"].as_str().unwrap().to_string();
    let tid = t["record"]["id"].as_i64().or(t["token_record"]["id"].as_i64()).unwrap_or(1);

    // first connect works and hello is accepted
    let mut ws = agent_ws(&base, &token).await;
    hello_ok(&mut ws, "rt_c_1", "c-native").await;
    let _ = ws.close(None).await;

    let (s, _) = req(&base, "POST", &format!("/api/v1/tokens/{tid}/revoke"), Some(json!({})), Some(&carol), None).await;
    assert!(s == 200 || s == 204, "revoke {s}");
    let url = format!("{base}/api/v1/agent/ws").replace("http://", "ws://");
    let mut r = url.into_client_request().unwrap();
    r.headers_mut().insert("authorization", format!("Bearer {token}").parse().unwrap());
    let refused = connect_async(r).await.is_err();
    assert!(refused, "revoked token must not connect");

    let mut r2 = format!("{base}/api/v1/agent/ws").replace("http://", "ws://").into_client_request().unwrap();
    r2.headers_mut().insert("authorization", "Bearer phub_bogus".parse().unwrap());
    assert!(connect_async(r2).await.is_err(), "bogus token must not connect");
}

#[tokio::test]
async fn queue_survives_disconnect_and_dispatches_to_matching_session() {
    let base = spawn().await;
    req_c(&base, "POST", "/api/v1/init", Some(json!({"username":"root","email":"root@t.l","password":"R00t-Pass!"}))).await;
    let root = login(&base, "root", "R00t-Pass!").await;
    req(&base, "POST", "/api/v1/users", Some(json!({"username":"dave","email":"d@t.l","password":"Us3r-Pass!","role":"user"})), Some(&root), None).await;
    let dave = login(&base, "dave", "Us3r-Pass!").await;
    let (_, t) = req(&base, "POST", "/api/v1/tokens", Some(json!({"label":"d"})), Some(&dave), None).await;
    let token = t["token"].as_str().unwrap().to_string();

    // connect once so the session record exists with real content, then drop
    // the connection (a runtime that dies with zero events leaves no session
    // row at all - ghost sweep - so this flow needs actual history)
    let mut ws = agent_ws(&base, &token).await;
    hello_ok(&mut ws, "rt_d_1", "dave-native").await;
    ws.send(Message::Text(json!({"v":1,"type":"event","runtime_id":"rt_d_1","seq":1,
        "event":{"kind":"message.end","class":"canonical","message_id":"d1","role":"user","text":"earlier note"}}).to_string().into())).await.unwrap();
    // wait for the ack so the row is durable before the disconnect sweep runs
    for _ in 0..15 {
        let Some(v) = next_json(&mut ws, Duration::from_secs(5)).await else { break };
        if v["type"] == "event.ack" {
            break;
        }
    }
    let _ = ws.close(None).await;
    tokio::time::sleep(Duration::from_millis(400)).await;

    let (_, sess) = req(&base, "GET", "/api/v1/sessions", None, Some(&dave), None).await;
    let ss = sess["sessions"][0]["id"].as_str().unwrap().to_string();

    // queue a prompt while the runtime is offline
    let (s, c) = req(&base, "POST", &format!("/api/v1/sessions/{ss}/commands"),
        Some(json!({"kind":"prompt","payload":{"text":"queued while offline"},"idempotency_key":"k1"})), Some(&dave), None).await;
    assert_eq!(s, 201, "{c:?}");
    let cid = c["command"]["id"].as_str().unwrap().to_string();

    // reconnect same runtime+session: the queued prompt must be delivered
    let mut ws = agent_ws(&base, &token).await;
    hello_ok(&mut ws, "rt_d_1", "dave-native").await;
    let mut delivered = false;
    for _ in 0..25 {
        let Some(v) = next_json(&mut ws, Duration::from_secs(5)).await else { break };
        if v["type"] == "command.execute" && v["command_id"] == cid {
            delivered = true;
            for st in ["acknowledged", "executing", "completed"] {
                ws.send(Message::Text(json!({"v":1,"type":"command.status","runtime_id":"rt_d_1","command_id":cid,"status":st}).to_string().into())).await.unwrap();
            }
            break;
        }
    }
    assert!(delivered, "queued prompt was not dispatched after reconnect");
    tokio::time::sleep(Duration::from_millis(300)).await;
    let (_, cmds) = req(&base, "GET", &format!("/api/v1/sessions/{ss}/commands"), None, Some(&dave), None).await;
    let c = cmds["commands"].as_array().unwrap().iter().find(|c| c["id"] == cid).unwrap();
    assert_eq!(c["status"], "completed", "{cmds:?}");
    let _ = ws.close(None).await;
}

#[tokio::test]
async fn foreign_agent_cannot_report_command_status() {
    let base = spawn().await;
    let (s, _, _c) = req_c(&base, "POST", "/api/v1/init", Some(json!({"username":"root","email":"root@t.l","password":"R00t-Pass!"}))).await;
    assert!(s == 201 || s == 409);
    let root = login(&base, "root", "R00t-Pass!").await;
    for name in ["alice", "bob"] {
        let (s, _) = req(&base, "POST", "/api/v1/users", Some(json!({"username":name,"email":format!("{name}@t.l"),"password":"Us3r-Pass!","role":"user"})), Some(&root), None).await;
        assert_eq!(s, 201);
    }
    let alice = login(&base, "alice", "Us3r-Pass!").await;
    let _bob = login(&base, "bob", "Us3r-Pass!").await;

    // alice's runtime is live and she dispatches a prompt
    let (_, tok, _) = req_c0(&base, "POST", "/api/v1/tokens", Some(json!({"label":"a"})), &alice).await;
    let mut aws = agent_ws(&base, &tok["token"].as_str().unwrap().to_string()).await;
    hello_ok(&mut aws, "rt_alice_2", "al-native").await;
    let (_, sess) = req(&base, "GET", "/api/v1/sessions", None, Some(&alice), None).await;
    let ss = sess["sessions"][0]["id"].as_str().unwrap().to_string();
    let (_, cmd, _) = req_c0(&base, "POST", &format!("/api/v1/sessions/{ss}/commands"), Some(json!({"kind":"prompt","payload":{"text":"hi"}})), &alice).await;
    let cid = cmd["command"]["id"].as_str().unwrap().to_string();

    // bob's agent tries to complete alice's command
    let (_, btok, _) = req_c0(&base, "POST", "/api/v1/tokens", Some(json!({"label":"b"})), &login(&base, "bob", "Us3r-Pass!").await).await;
    let mut bws = agent_ws(&base, &btok["token"].as_str().unwrap().to_string()).await;
    hello_ok(&mut bws, "rt_bob_2", "bo-native").await;
    bws.send(Message::Text(json!({"v":1,"type":"command.status","runtime_id":"rt_bob_2","command_id":cid,"status":"completed"}).to_string().into())).await.unwrap();
    tokio::time::sleep(Duration::from_millis(500)).await;

    let (_, cmds) = req(&base, "GET", &format!("/api/v1/sessions/{ss}/commands"), None, Some(&alice), None).await;
    let mine = cmds["commands"].as_array().unwrap().iter().find(|c| c["id"] == json!(cid)).unwrap().clone();
    assert_ne!(mine["status"], json!("completed"), "foreign agent completed a command it does not own");

    // alice's own runtime may still complete it (guard must not break legit flow)
    aws.send(Message::Text(json!({"v":1,"type":"command.status","runtime_id":"rt_alice_2","command_id":cid,"status":"completed"}).to_string().into())).await.unwrap();
    for _ in 0..20 {
        let (_, cmds) = req(&base, "GET", &format!("/api/v1/sessions/{ss}/commands"), None, Some(&alice), None).await;
        let mine = cmds["commands"].as_array().unwrap().iter().find(|c| c["id"] == json!(cid)).unwrap().clone();
        if mine["status"] == json!("completed") { return; }
        tokio::time::sleep(Duration::from_millis(250)).await;
    }
    panic!("owner's own status report never landed");
}

#[tokio::test]
/* regression: bug46 bug49 - subagent rows visible as children, prompts refused, interrupt allowed */
async fn subagent_sessions_refuse_prompts_but_allow_interrupt() {
    let base = spawn().await;
    let (s, _, _c) = req_c(&base, "POST", "/api/v1/init", Some(json!({"username":"root","email":"root@t.l","password":"R00t-Pass!"}))).await;
    assert!(s == 201 || s == 409);
    let root = login(&base, "root", "R00t-Pass!").await;
    let (s, _) = req(&base, "POST", "/api/v1/users", Some(json!({"username":"alice","email":"a@t.l","password":"Us3r-Pass!","role":"user"})), Some(&root), None).await;
    assert_eq!(s, 201);
    let alice = login(&base, "alice", "Us3r-Pass!").await;
    let (_, tok, _) = req_c0(&base, "POST", "/api/v1/tokens", Some(json!({"label":"a"})), &alice).await;
    let token = tok["token"].as_str().unwrap().to_string();

    // parent runtime links a child by name before the child even exists
    let mut pws = agent_ws(&base, &token).await;
    hello_ok(&mut pws, "rt_parent_1", "par-native").await;
    pws.send(Message::Text(json!({"v":1,"type":"event","runtime_id":"rt_parent_1","seq":1,
        "event":{"kind":"session.link","class":"intermediate","payload":{"agent":{"name":"scout#a1b2","id":"a1b2","type":"scout"}}}}).to_string().into())).await.unwrap();
    tokio::time::sleep(Duration::from_millis(300)).await;

    // child connects under the linked name (custom hello: hello_ok fixes name)
    let mut cws = agent_ws(&base, &token).await;
    cws.send(Message::Text(json!({"v":1,"type":"hello","runtime_id":"rt_child_1","machine_name":"box","pi_version":"t",
        "capabilities":["prompt","interrupt"],"last_seq":0,
        "active_session":{"native_id":"chi-native","name":"scout#a1b2","cwd":"/c"}}).to_string().into())).await.unwrap();
    for _ in 0..15 {
        match tokio::time::timeout(Duration::from_secs(5), futures_util::StreamExt::next(&mut cws)).await {
            Ok(Some(Ok(Message::Text(t)))) => {
                let v: Value = serde_json::from_str(&t).unwrap();
                if v["type"] == "hello.ok" { break; }
            }
            _ => panic!("no hello.ok for child"),
        }
    }

    // wait for the parked link to resolve onto the child session
    let mut cid = String::new();
    for _ in 0..20 {
        let (_, sess) = req(&base, "GET", "/api/v1/sessions", None, Some(&alice), None).await;
        if let Some(c) = sess["sessions"].as_array().unwrap().iter().find(|s| s["parent_session_id"] != json!(null)) {
            cid = c["id"].as_str().unwrap().to_string();
            break;
        }
        tokio::time::sleep(Duration::from_millis(250)).await;
    }
    assert!(!cid.is_empty(), "link never resolved");

    let (st, body, _) = req_c0(&base, "POST", &format!("/api/v1/sessions/{cid}/commands"), Some(json!({"kind":"prompt","payload":{"text":"oops"}})), &alice).await;
    assert_eq!(st, 409, "prompt on subagent session must be refused: {body:?}");
    let (st2, b2, _) = req_c0(&base, "POST", &format!("/api/v1/sessions/{cid}/commands"), Some(json!({"kind":"interrupt","payload":{}})), &alice).await;
    assert!(st2 == 201 || st2 == 200, "interrupt on a runaway child must stay usable: {st2} {b2:?}");
}

#[tokio::test]
async fn runtime_detach_clears_stale_busy() {
    let base = spawn().await;
    let (s, _, _c) = req_c(&base, "POST", "/api/v1/init", Some(json!({"username":"root","email":"root@t.l","password":"R00t-Pass!"}))).await;
    assert!(s == 201 || s == 409);
    let root = login(&base, "root", "R00t-Pass!").await;
    let (s, _) = req(&base, "POST", "/api/v1/users", Some(json!({"username":"alice","email":"a@t.l","password":"Us3r-Pass!","role":"user"})), Some(&root), None).await;
    assert_eq!(s, 201);
    let alice = login(&base, "alice", "Us3r-Pass!").await;
    let (_, tok, _) = req_c0(&base, "POST", "/api/v1/tokens", Some(json!({"label":"a"})), &alice).await;
    let mut aws = agent_ws(&base, &tok["token"].as_str().unwrap().to_string()).await;
    hello_ok(&mut aws, "rt_busy_1", "busy-native").await;
    aws.send(Message::Text(json!({"v":1,"type":"event","runtime_id":"rt_busy_1","seq":1,
        "event":{"kind":"agent.state","class":"presence","payload":{"busy":true,"stamp":1000}}}).to_string().into())).await.unwrap();

    let is_busy = |base: &String, alice: &Jar| {
        let base = base.clone(); let alice = alice.clone();
        async move {
            let (_, sess) = req(&base, "GET", "/api/v1/sessions", None, Some(&alice), None).await;
            sess["sessions"].as_array().unwrap().iter().any(|s| s["busy"] == json!(true))
        }
    };
    let mut saw_busy = false;
    for _ in 0..20 {
        if is_busy(&base, &alice).await { saw_busy = true; break; }
        tokio::time::sleep(Duration::from_millis(250)).await;
    }
    assert!(saw_busy, "agent.state busy never landed");

    // hard disconnect mid-busy: the hub must stop claiming it is generating
    let _ = aws.close(None).await;
    for _ in 0..20 {
        if !is_busy(&base, &alice).await { return; }
        tokio::time::sleep(Duration::from_millis(250)).await;
    }
    panic!("busy stayed set after the runtime disconnected");
}

#[tokio::test]
async fn queue_gauge_survives_for_cold_readers() {
    let base = spawn().await;
    let (s, _, _c) = req_c(&base, "POST", "/api/v1/init", Some(json!({"username":"root","email":"root@t.l","password":"R00t-Pass!"}))).await;
    assert!(s == 201 || s == 409);
    let root = login(&base, "root", "R00t-Pass!").await;
    let (s, _) = req(&base, "POST", "/api/v1/users", Some(json!({"username":"alice","email":"a@t.l","password":"Us3r-Pass!","role":"user"})), Some(&root), None).await;
    assert_eq!(s, 201);
    let alice = login(&base, "alice", "Us3r-Pass!").await;
    let (_, tok, _) = req_c0(&base, "POST", "/api/v1/tokens", Some(json!({"label":"a"})), &alice).await;
    let mut aws = agent_ws(&base, &tok["token"].as_str().unwrap().to_string()).await;
    hello_ok(&mut aws, "rt_q_1", "q-native").await;
    let (_, sess) = req(&base, "GET", "/api/v1/sessions", None, Some(&alice), None).await;
    let ss = sess["sessions"][0]["id"].as_str().unwrap().to_string();

    macro_rules! send_ev {
        ($ev:expr, $seq:expr) => {
            aws.send(Message::Text(
                json!({"v":1,"type":"event","runtime_id":"rt_q_1","seq":$seq,"event":$ev}).to_string().into(),
            ))
            .await
            .unwrap()
        };
    }
    send_ev!(json!({"kind":"agent.state","class":"presence","payload":{"busy":true,"stamp":1}}), 1);
    send_ev!(json!({"kind":"agent.queue","class":"intermediate","payload":{"digest":"abc123","steering":["hold this"],"follow_up":[],"api":1,"stamp":2}}), 2);
    tokio::time::sleep(Duration::from_millis(400)).await;

    // a fresh cold reader sees the gauge even without the live event ever
    // having reached the browser
    let (_, evs) = req(&base, "GET", &format!("/api/v1/sessions/{ss}/events"), None, Some(&alice), None).await;
    let q = evs["events"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|e| e["kind"] == json!("agent.queue"))
        .last()
        .cloned();
    assert!(q.is_some(), "cold view lost the queue gauge");
    assert_eq!(q.unwrap()["payload"]["steering"][0], json!("hold this"));

    // idle again (pi drains while settling): the gauge must not haunt the view
    send_ev!(json!({"kind":"agent.state","class":"presence","payload":{"busy":false,"stamp":3}}), 3);
    tokio::time::sleep(Duration::from_millis(400)).await;
    let (_, evs) = req(&base, "GET", &format!("/api/v1/sessions/{ss}/events"), None, Some(&alice), None).await;
    let gone = !evs["events"]
        .as_array()
        .unwrap()
        .iter()
        .any(|e| e["kind"] == json!("agent.queue") && e["payload"]["digest"] == json!("abc123"));
    assert!(gone, "queue chips reappear on an idle session");
}

#[tokio::test]
// regression: bug68 - transcript search indexes live events, tenants stay sealed
async fn fts_search_indexes_live_events_and_honors_tenants() {
    let base = spawn().await;
    let (s, _, _) = req_c(&base, "POST", "/api/v1/init", Some(json!({"username":"root","email":"root@t.l","password":"R00t-Pass!"}))).await;
    assert!(s == 201 || s == 409);
    let root = login(&base, "root", "R00t-Pass!").await;
    for (u, e) in [("alice", "a@t.l"), ("bob", "b@t.l")] {
        let (s, _) = req(&base, "POST", "/api/v1/users", Some(json!({"username":u,"email":e,"password":"Us3r-Pass!","role":"user"})), Some(&root), None).await;
        assert_eq!(s, 201);
    }
    let alice = login(&base, "alice", "Us3r-Pass!").await;
    let bob = login(&base, "bob", "Us3r-Pass!").await;
    let (_, tok, _) = req_c0(&base, "POST", "/api/v1/tokens", Some(json!({"label":"a"})), &alice).await;
    let mut aws = agent_ws(&base, &tok["token"].as_str().unwrap().to_string()).await;
    hello_ok(&mut aws, "rt_s_1", "s-native").await;
    let (_, sess) = req(&base, "GET", "/api/v1/sessions", None, Some(&alice), None).await;
    let ss = sess["sessions"][0]["id"].as_str().unwrap().to_string();

    aws.send(Message::Text(
        json!({"v":1,"type":"event","runtime_id":"rt_s_1","seq":1,
            "session":{"native_id":"s-native","model":"t","context_used":1,"context_max":2},
            "event":{
            "kind":"message.end","class":"canonical",
            "payload":{"message_id":"im9","role":"assistant","text":"the mango cart rolled past the window"}
        }}).to_string().into(),
    ))
    .await
    .unwrap();

    // triggers index synchronously with ingest; retry only for HTTP/ack races
    let mut hits = json!([]);
    for _ in 0..40 {
        let (s, r) = req(&base, "GET", &format!("/api/v1/sessions/{ss}/search?q=mango"), None, Some(&alice), None).await;
        assert_eq!(s, 200);
        hits = r["results"].clone();
        if !hits.as_array().map(|a| a.is_empty()).unwrap_or(true) {
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    assert_eq!(hits[0]["kind"], "message.end");
        let snip = hits[0]["snippet"].as_str().unwrap().to_string();
    assert!(snip.contains("\u{1}man") && snip.contains("assistant"), "{snip}");

    // short queries answer empty (trigram floor), not an error
    let (s, r) = req(&base, "GET", &format!("/api/v1/sessions/{ss}/search?q=ma"), None, Some(&alice), None).await;
    assert_eq!(s, 200);
    assert_eq!(r["results"].as_array().unwrap().len(), 0);

    // bob cannot search alice's session
    let (s, _) = req(&base, "GET", &format!("/api/v1/sessions/{ss}/search?q=mango"), None, Some(&bob), None).await;
    assert!(s >= 400);
}

#[tokio::test]
async fn agent_accepts_subprotocol_token_and_echoes_it() {
    let base = spawn().await;
    let (s, _, _) = req_c(&base, "POST", "/api/v1/init", Some(json!({"username":"root","email":"root@t.l","password":"R00t-Pass!"}))).await;
    assert!(s == 201 || s == 409);
    let root = login(&base, "root", "R00t-Pass!").await;
    let (_, tok, _) = req_c0(&base, "POST", "/api/v1/tokens", Some(json!({"label":"p"})), &root).await;
    let token = tok["token"].as_str().unwrap().to_string();

    // token via offered subprotocol: the response must echo it back
    let url = format!("{base}/api/v1/agent/ws").replace("http://", "ws://");
    let mut r = url.clone().into_client_request().unwrap();
    r.headers_mut().insert("sec-websocket-protocol", format!("pi-hub-auth.{token}").parse().unwrap());
    let (mut ws, resp) = connect_async(r).await.expect("subprotocol handshake");
    assert_eq!(
        resp.headers().get("sec-websocket-protocol").and_then(|v| v.to_str().ok()),
        Some(format!("pi-hub-auth.{token}").as_str()),
        "server must echo the authenticated protocol"
    );
    hello_ok(&mut ws, "rt_proto", "proto-native").await;

    // a garbage protocol token is a plain auth failure, not an echo
    let mut r2 = url.into_client_request().unwrap();
    r2.headers_mut().insert("sec-websocket-protocol", "pi-hub-auth.phub_nope".parse().unwrap());
    let err = connect_async(r2).await.expect_err("bogus token must not upgrade");
    let rejected = match &err {
        tokio_tungstenite::tungstenite::Error::Http(resp) => resp.status().as_u16(),
        _ => 0,
    };
    assert!(rejected == 401 || rejected == 403, "unexpected: {err:?}");
}

// regression: bug81 - the gauge replay row must not lie about its id.
// The events window response carries a synthetic agent.queue replay row for
// busy sessions; it shipped with id = i64::MAX. The web view derives the
// snapshot ceiling from the last row's id to trim live-streamed duplicates
// (#79), so the poison row made the trim drop EVERY live row that streamed
// during a fetch: one of two console steers vanished from the web view while
// both were stored (prod vox session, queue digest set, busy). The response
// must expose the true committed ceiling as last_id, and the replay row must
// carry the session's real max id.
#[tokio::test]
async fn bug81_gauge_replay_keeps_the_ceiling_honest() {
    let base = spawn().await;
    let (s, _, _) = req_c(&base, "POST", "/api/v1/init", Some(json!({"username":"root","email":"root@t.l","password":"R00t-Pass!"}))).await;
    assert!(s == 201 || s == 409);
    let root = login(&base, "root", "R00t-Pass!").await;
    let (_, tok, _) = req_c0(&base, "POST", "/api/v1/tokens", Some(json!({"label":"b81"})), &root).await;
    let mut aws = agent_ws(&base, &tok["token"].as_str().unwrap().to_string()).await;
    hello_ok(&mut aws, "rt_b81_1", "b81-native").await;
    let (_, sess) = req(&base, "GET", "/api/v1/sessions", None, Some(&root), None).await;
    let ss = sess["sessions"][0]["id"].as_str().unwrap().to_string();

    for (i, (kind, class, payload)) in [
        ("agent.state", "intermediate", json!({"busy":true})),
        ("message.end", "canonical", json!({"message_id":"u81","role":"user","text":"steer one"})),
        ("agent.queue", "canonical", json!({"api":1,"digest":"d81","steering":["steer two"],"follow_up":[]})),
    ]
    .iter()
    .enumerate()
    {
        aws.send(Message::Text(
            json!({"v":1,"type":"event","runtime_id":"rt_b81_1","seq":(i as i64) + 1,
                "session":{"native_id":"b81-native","model":"t","context_used":1,"context_max":2},
                "event":{"kind":kind,"class":class,"payload":payload}})
                .to_string()
                .into(),
        ))
        .await
        .unwrap();
    }
    tokio::time::sleep(Duration::from_millis(250)).await;

    let (s, r) = req(&base, "GET", &format!("/api/v1/sessions/{ss}/events?limit=50"), None, Some(&root), None).await;
    assert_eq!(s, 200);
    let events = r["events"].as_array().unwrap();
    // the replay row is appended after the window: assert on the TAIL row
    let replay = events.last().expect("non-empty events");
    assert_eq!(replay["kind"], "agent.queue", "busy session ends with queue replay");
    assert_ne!(
        replay["id"].as_i64().unwrap(),
        i64::MAX,
        "bug81: gauge replay row must carry a real id, not i64::MAX"
    );
    let real = events
        .iter()
        .filter(|e| e["kind"] != "agent.queue" || e["id"].as_i64().unwrap() != i64::MAX)
        .map(|e| e["id"].as_i64().unwrap())
        .max()
        .unwrap();
    assert!(real > 0, "session must have stored events");
    assert!(replay["id"].as_i64().unwrap() <= real, "replay id must not exceed real rows");
}
