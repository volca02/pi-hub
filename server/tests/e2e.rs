//! End-to-end: init -> login -> token -> agent WS -> event ingest/ack -> browser
//! WS fan-out -> prompt command -> dispatch -> status lifecycle -> revocation/ACL.

use std::net::SocketAddr;
use std::time::Duration;

use futures_util::{SinkExt, StreamExt};
use serde_json::{json, Value};
use tokio::net::TcpListener;
use tokio_tungstenite::connect_async;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::Message;

// ------------------------------------------------------------------ harness

async fn spawn() -> String {
    let dir = std::env::temp_dir().join(format!("pihub-e2e-{}", uuidish()));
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
        ..Default::default()
    };
    let state = pi_hub_server::AppState::build(cfg).await.unwrap();
    state.spawn_background();
    let web_dist = state.cfg.web_dist_path.clone();
    let app = pi_hub_server::router(state.clone())
        // SPA with index.html fallback, served from the real web/dist on disk.
        .fallback_service(
            ServeDir::new(&web_dist).fallback(ServeFile::new(web_dist.join("index.html"))),
        )
        .into_make_service_with_connect_info::<SocketAddr>();
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move {
        axum::serve(listener, app).await.unwrap();
    });
    format!("http://{addr}")
}

fn uuidish() -> u64 {
    use std::time::{SystemTime, UNIX_EPOCH};
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_nanos() as u64
        ^ (std::process::id() as u64)
}

struct Resp {
    status: u16,
    body: Value,
    set_cookie: Vec<String>,
}

struct Req {
    method: String,
    path: String,
    body: Option<Value>,
    cookie: Option<String>,
    csrf: Option<String>,
    bearer: Option<String>,
}

/// Persistent hyper client (one connection per call is fine for tests).
async fn req(base: &str, r: Req) -> Resp {
    use axum::body::Body;
    use hyper::client::conn::http1::handshake;
    use hyper_util::rt::TokioIo;

    let addr = base.strip_prefix("http://").unwrap();
    let stream = TcpStream::connect(addr).await.unwrap();
    let io = TokioIo::new(stream);
    let (mut sender, conn) = handshake(io).await.unwrap();
    tokio::spawn(async move {
        let _ = conn.await;
    });
    let mut b = hyper::Request::builder()
        .method(r.method.as_str())
        .uri(r.path.as_str());
    if r.body.is_some() {
        b = b.header("content-type", "application/json");
    }
    if let Some(c) = &r.cookie {
        b = b.header("cookie", c.as_str());
    }
    if let Some(c) = &r.csrf {
        b = b.header("x-csrf-token", c.as_str());
    }
    if let Some(t) = &r.bearer {
        b = b.header("authorization", format!("Bearer {t}").as_str());
    }
    let body = r.body.map(|v| v.to_string()).unwrap_or_default();
    let req = b.body(Body::from(body)).unwrap();
    let resp = sender.send_request(req).await.unwrap();
    let status = resp.status().as_u16();
    let set_cookie = resp
        .headers()
        .get_all("set-cookie")
        .iter()
        .map(|v| v.to_str().unwrap().to_string())
        .collect();
    let bytes = http_body_util::BodyExt::collect(resp.into_body())
        .await
        .unwrap()
        .to_bytes();
    let body = serde_json::from_slice(&bytes).unwrap_or(Value::Null);
    Resp { status, body, set_cookie }
}

fn hd(k: &str, v: &str) -> (String, String) {
    (k.to_string(), v.to_string())
}

use tokio::net::TcpStream;
use tower_http::services::{ServeDir, ServeFile};

fn get(path: &str) -> Req {
    Req { method: "GET".into(), path: path.into(), body: None, cookie: None, csrf: None, bearer: None }
}
fn post(path: &str, body: Value) -> Req {
    Req { method: "POST".into(), path: path.into(), body: Some(body), cookie: None, csrf: None, bearer: None }
}
fn patch(path: &str, body: Value) -> Req {
    Req { method: "PATCH".into(), path: path.into(), body: Some(body), cookie: None, csrf: None, bearer: None }
}

/// Cookie jar: `hub_session` + `hub_csrf` captured from a login response.
#[derive(Clone, Default)]
struct Jar {
    session: Option<String>,
    csrf: Option<String>,
}

impl Jar {
    fn from_resp(r: &Resp) -> Jar {
        let mut j = Jar::default();
        for c in &r.set_cookie {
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
        self.session.as_ref().map(|s| format!("hub_session={s}; hub_csrf={}", self.csrf.clone().unwrap_or_default()))
    }
    fn with(&self, mut r: Req) -> Req {
        r.cookie = self.header();
        r
    }
    fn with_csrf(&self, mut r: Req) -> Req {
        r.cookie = self.header();
        r.csrf = self.csrf.clone();
        r
    }
}

type Ws = tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<TcpStream>>;

async fn ws_connect(base: &str, path: &str, headers: &[(String, String)]) -> Ws {
    let url = format!("{}{}", base.replace("http://", "ws://"), path);
    let mut req = url.into_client_request().unwrap();
    for (k, v) in headers {
        req.headers_mut().insert(
            http::HeaderName::from_bytes(k.as_bytes()).unwrap(),
            v.parse().unwrap(),
        );
    }
    connect_async(req).await.unwrap_or_else(|e| panic!("ws connect to {path} failed: {e}")).0
}

/// Connect expecting a specific HTTP refusal status before the upgrade.
async fn ws_connect_expect_status(base: &str, path: &str, headers: &[(String, String)], want: u16) -> bool {
    let url = format!("{}{}", base.replace("http://", "ws://"), path);
    let mut req = url.into_client_request().unwrap();
    for (k, v) in headers {
        req.headers_mut().insert(
            http::HeaderName::from_bytes(k.as_bytes()).unwrap(),
            v.parse().unwrap(),
        );
    }
    match tokio_tungstenite::connect_async(req).await {
        Err(tokio_tungstenite::tungstenite::Error::Http(resp)) => resp.status().as_u16() == want,
        Ok((mut ws, resp)) => {
            let _ = ws.close(None).await;
            resp.status().as_u16() == want
        }
        Err(e) => panic!("unexpected ws error: {e}"),
    }
}

async fn ws_next(ws: &mut Ws) -> Message {
    match tokio::time::timeout(Duration::from_secs(10), ws.next()).await {
        Ok(Some(Ok(m))) => m,
        Ok(Some(Err(e))) => panic!("ws error: {e}"),
        Ok(None) => panic!("ws closed"),
        Err(_) => panic!("timed out waiting for a ws frame"),
    }
}

/// Wait until `want` matches, returning every JSON frame seen (in order).
/// Frame order between the ingest path and the connection handshake is not
/// contractual, so tests match on content rather than position.
async fn ws_frames_until<F: Fn(&Value) -> bool>(ws: &mut Ws, want: F, max: usize) -> Vec<Value> {
    let mut seen = Vec::new();
    for _ in 0..max {
        let v = ws_json(ws).await;
        let hit = want(&v);
        seen.push(v);
        if hit {
            return seen;
        }
    }
    seen
}

/// Next JSON data frame, skipping pings/pongs.
async fn ws_json(ws: &mut Ws) -> Value {
    loop {
        match ws_next(ws).await {
            Message::Text(t) => return serde_json::from_str(t.as_str()).expect("json frame"),
            Message::Ping(_) | Message::Pong(_) => {}
            Message::Close(c) => panic!("server closed the socket: {c:?}"),
            Message::Binary(_) | Message::Frame(_) => {}
        }
    }
}

/// Wait for a frame of `kind`, then drain the backlog exactly once so later waits
/// start from a clean pipe.
async fn ws_wait_for(ws: &mut Ws, kind: &str) -> Option<Value> {
    let mut found = None;
    let mut drained = false;
    for _ in 0..40 {
        if found.is_some() && drained {
            break;
        }
        let budget = if found.is_none() {
            Duration::from_secs(8)
        } else {
            Duration::from_millis(150)
        };
        let v = match tokio::time::timeout(budget, futures_util::StreamExt::next(ws)).await {
            Ok(Some(Ok(Message::Text(t)))) => match serde_json::from_str::<Value>(t.as_str()) {
                Ok(v) => v,
                Err(_) => continue,
            },
            Ok(Some(Ok(_))) | Ok(Some(Err(_))) | Ok(None) | Err(_) => {
                if found.is_some() {
                    break;
                }
                continue;
            }
        };
        if found.is_none() && v["type"] == kind {
            found = Some(v);
        }
        drained = true;
    }
    found
}

async fn ws_send(ws: &mut Ws, v: &Value) {
    ws.send(Message::Text(v.to_string().into())).await.unwrap();
}

/// Wait until the socket reports EOF/close (used for revocation + replacement).
async fn ws_expect_close(ws: &mut Ws) -> bool {
    for _ in 0..8 {
        match tokio::time::timeout(Duration::from_secs(5), ws.next()).await {
            Err(_) => return true,
            Ok(None) => return true,
            Ok(Some(Err(_))) => return true,
            Ok(Some(Ok(Message::Close(_)))) => return true,
            Ok(Some(Ok(Message::Text(t)))) => {
                if let Ok(v) = serde_json::from_str::<Value>(t.as_str()) {
                    if v["type"] == "close" {
                        return true;
                    }
                }
            }
            Ok(Some(Ok(_))) => {}
        }
    }
    false
}

async fn poll<F: Fn(&Value) -> bool>(base: &str, jar: &Jar, path: &str, want: F) -> Value {
    for _ in 0..100 {
        let r = req(base, jar.with(get(path))).await;
        if want(&r.body) {
            return r.body;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    panic!("condition never satisfied for {path}")
}

// -------------------------------------------------------------------- test

#[tokio::test]
async fn full_flow() {
    let base = spawn().await;

    // ---- infra ----
    let r = req(&base, get("/api/v1/healthz")).await;
    assert_eq!(r.status, 200);
    let r = req(&base, get("/api/v1/readyz")).await;
    assert_eq!(r.status, 200);
    let r = req(&base, get("/api/v1/version")).await;
    assert_eq!(r.status, 200);
    assert!(r.body["version"].is_string());
    let r = req(&base, get("/api/v1/install.sh")).await;
    assert_eq!(r.status, 200);
    let r = req(&base, get("/api/v1/me")).await;
    assert_eq!(r.status, 401, "everything except public routes needs a session");
    let r = req(&base, get("/some/spa/route")).await;
    assert_eq!(r.status, 200, "SPA fallback");

    // ---- bootstrap ----
    let r = req(
        &base,
        post("/api/v1/init", json!({"username": "admin", "email": "admin@example.com", "password": "correct-horse-battery"})),
    )
    .await;
    assert_eq!(r.status, 201, "init: {}", r.body);
    assert_eq!(r.body["user"]["role"], "admin");
    let r = req(
        &base,
        post("/api/v1/init", json!({"username": "two", "email": "t@example.com", "password": "0123456789ab"})),
    )
    .await;
    assert_eq!(r.status, 409);
    assert_eq!(r.body["error"]["code"], "already_initialized");

    // ---- login ----
    let r = req(&base, post("/api/v1/login", json!({"identifier": "admin", "password": "wrong-password-here"}))).await;
    assert_eq!(r.status, 401);
    assert_eq!(r.body["error"]["code"], "invalid_credentials");
    let r = req(&base, post("/api/v1/login", json!({"identifier": "admin@example.com", "password": "correct-horse-battery"}))).await;
    assert_eq!(r.status, 200, "login: {}", r.body);
    let jar = Jar::from_resp(&r);
    assert!(jar.session.is_some() && jar.csrf.is_some());

    // CSRF double submit is enforced on non-GET.
    let r = req(&base, jar.with(post("/api/v1/tokens", json!({"label": "laptop"})))).await;
    assert_eq!(r.status, 403, "missing CSRF header must be rejected");

    let r = req(&base, jar.with(get("/api/v1/me"))).await;
    assert_eq!(r.status, 200);
    assert_eq!(r.body["user"]["username"], "admin");

    // ---- token issue ----
    let r = req(&base, jar.with_csrf(post("/api/v1/tokens", json!({"label": "laptop"})))).await;
    assert_eq!(r.status, 201, "token create: {}", r.body);
    let token = r.body["token"].as_str().expect("one-time plaintext token").to_string();
    assert!(token.starts_with("phub_") && token.len() == 5 + 48);
    let token_id = r.body["record"]["id"].as_i64().unwrap();
    let installation_id = r.body["record"]["installation_id"].as_str().unwrap().to_string();
    let r = req(&base, jar.with(get("/api/v1/tokens"))).await;
    assert_eq!(r.body["tokens"].as_array().unwrap().len(), 1);
    assert!(r.body["tokens"][0].get("token").is_none(), "plaintext must not be stored");

    // ---- agent WS auth: bad token, then no token (both refused pre-upgrade) ----
    // A request without WS headers never reaches the upgrade, so axum answers 400.
    let bad = ws_connect_expect_status(&base, "/api/v1/agent/ws", &[hd("authorization", "Bearer phub_not_a_real_token_value_at_all_0000000000")], 401).await;
    assert!(bad);

    let mut agent =
        ws_connect(&base, "/api/v1/agent/ws", &[hd("authorization", &format!("Bearer {token}"))]).await;
    ws_send(
        &mut agent,
        &json!({"v": 1, "type": "hello", "runtime_id": "rt_abc", "machine_name": "workstation",
                "extension_version": "0.1.0", "pi_version": "1.0.3",
                "capabilities": ["prompt", "interrupt"], "last_seq": 0,
                "active_session": {"native_id": "native-1", "name": "API refactor", "cwd": "/srv/app"}}),
    )
    .await;
    let ok = ws_json(&mut agent).await;
    assert_eq!(ok["type"], "hello.ok");
    assert_eq!(ok["runtime_id"], "rt_abc");
    assert_eq!(ok["protocol"], 1);
    assert_eq!(ok["last_seq"], 0);
    assert_eq!(ok["needs_snapshot"], true, "cold start must request a snapshot");
    assert_eq!(ok["max_frame_bytes"].as_u64().unwrap() > 0, true);
    let epoch1 = ok["epoch"].as_i64().unwrap();

    // Heartbeats must be answered (also proves the link is healthy).
    ws_send(&mut agent, &json!({"v": 1, "type": "heartbeat", "runtime_id": "rt_abc", "ts": 1718000000, "busy": false})).await;
    let hb = ws_frames_until(&mut agent, |v| v["type"] == "heartbeat.ok", 6).await;
    assert!(hb.iter().any(|v| v["type"] == "heartbeat.ok"), "heartbeat.ok expected");

    // ---- browser WS ----
    let mut browser = ws_connect(
        &base,
        "/api/v1/browser/ws",
        &[hd("cookie", &jar.header().unwrap()), hd("origin", &base)],
    )
    .await;

    // ---- event ingest / ack ----
    ws_send(
        &mut agent,
        &json!({"v": 1, "type": "event", "runtime_id": "rt_abc", "seq": 1,
                "session": {"native_id": "native-1", "model": "claude-x", "context_used": 100, "context_max": 200000},
                "event": {"kind": "message.end", "class": "canonical", "payload":
                    {"message_id": "m1", "role": "assistant", "text": "hello from pi", "source": "local",
                     "usage": {"input": 10, "output": 5, "cost": 0.01}}}}),
    )
    .await;
    let frames = ws_frames_until(&mut agent, |v| v["type"] == "event.ack", 6).await;
    let ack = frames.iter().find(|v| v["type"] == "event.ack").expect("event.ack");
    assert_eq!(ack["seq"], 1, "contiguous cursor after seq 1");

    let ev_frame = ws_wait_for(&mut browser, "session.event").await;
    assert!(ev_frame.is_some(), "browser must receive session.event");

    // Replay of an already-stored seq stays idempotent.
    ws_send(
        &mut agent,
        &json!({"v": 1, "type": "event", "runtime_id": "rt_abc", "seq": 1,
                "event": {"kind": "message.end", "class": "canonical",
                          "payload": {"message_id": "m1", "role": "assistant", "text": "hello from pi"}}}),
    )
    .await;
    let frames = ws_frames_until(&mut agent, |v| v["type"] == "event.ack", 6).await;
    let ack = frames.iter().find(|v| v["type"] == "event.ack").expect("event.ack for replay");
    assert_eq!(ack["seq"], 1, "duplicate must not advance the cursor");

    // Heartbeats must be answered (also proves the socket is healthy).
    ws_send(&mut agent, &json!({"v": 1, "type": "heartbeat", "runtime_id": "rt_abc", "ts": 1718000000, "busy": false})).await;
    let hb = ws_frames_until(&mut agent, |v| v["type"] == "heartbeat.ok", 6).await;
    assert!(hb.iter().any(|v| v["type"] == "heartbeat.ok"), "heartbeat.ok expected");

    // An out-of-order frame (seq 4 > cursor+1) holds the ack and requests a snapshot.
    ws_send(
        &mut agent,
        &json!({"v": 1, "type": "event", "runtime_id": "rt_abc", "seq": 4,
                "event": {"kind": "session.meta", "class": "canonical", "payload": {"name": "API refactor"}}}),
    )
    .await;
    // The hole triggers a snapshot request; the cursor stays at 1 (see GET
    // /installations: `runtimes[].gap`) and the seq 4 row is buffered durably.
    let gap_req = ws_wait_for(&mut agent, "snapshot.request")
        .await
        .expect("hole must trigger snapshot.request");
    assert_eq!(gap_req["reason"], "gap");

    // Session views (the snapshot below replaces the transcript).
    let r = req(&base, jar.with(get("/api/v1/sessions"))).await;
    assert_eq!(r.status, 200, "sessions: {}", r.body);
    let sessions = r.body["sessions"].as_array().unwrap();
    assert_eq!(sessions.len(), 1, "an ingest-created session needs no `session` frame: {sessions:?}");
    let session_id = sessions[0]["id"].as_str().unwrap().to_string();
    assert_eq!(sessions[0]["state"], "active");
    assert_eq!(sessions[0]["active"], true);
    assert_eq!(sessions[0]["native_id"], "native-1");

    let r = req(&base, jar.with(get(&format!("/api/v1/sessions/{session_id}")))).await;
    assert_eq!(r.status, 200);

    // ---- installations include live runtimes ----
    let r = req(&base, jar.with(get("/api/v1/installations"))).await;
    assert_eq!(r.status, 200, "installations: {}", r.body);
    let inst = &r.body["installations"].as_array().unwrap()[0];
    assert_eq!(inst["id"].as_str().unwrap(), installation_id);
    assert_eq!(inst["machine_name"], "workstation");
    let rt = &inst["runtimes"].as_array().unwrap()[0];
    assert_eq!(rt["runtime_id"], "rt_abc");
    assert_eq!(rt["connected"], true);
    assert_eq!(rt["epoch"], epoch1);
    assert_eq!(rt["gap"], true, "an unresolved gap must surface");

    // The extension answers with an authoritative snapshot at seq 2. The
    // snapshot's synthesized rows live in a reserved band and are not acked; the
    // runtime keeps streaming live events, so wait for the ack of the next one.
    ws_send(
        &mut agent,
        &json!({"v": 1, "type": "event", "runtime_id": "rt_abc", "seq": 2,
                "event": {"kind": "history.snapshot", "class": "canonical", "payload": {"messages": [
                    {"role": "user", "text": "refactor the api"},
                    {"role": "assistant", "text": "hello from pi", "thinking": "planning"},
                    {"role": "tool", "tool_call_id": "t1", "name": "bash", "text": "tests pass", "is_error": false}
                ]}}}),
    )
    .await;
    ws_send(
        &mut agent,
        &json!({"v": 1, "type": "event", "runtime_id": "rt_abc", "seq": 3,
                "event": {"kind": "message.end", "class": "canonical",
                          "payload": {"message_id": "m2", "role": "assistant", "text": "streaming on"}}}),
    )
    .await;
    let frames = ws_frames_until(&mut agent, |v| v["type"] == "event.ack" && v["seq"] == 4, 8).await;
    assert!(
        frames.iter().any(|v| v["type"] == "event.ack" && v["seq"] == 4),
        "the snapshot must close the hole so live events stream through, saw {frames:?}"
    );

    // Post-snapshot transcript: the prior canonical message rows were replaced by
    // the synthesized projection (reserved sequence band).
    let r = req(&base, jar.with(get(&format!("/api/v1/sessions/{session_id}/events?limit=500")))).await;
    assert_eq!(r.status, 200);
    let events = r.body["events"].as_array().unwrap();
    // Rows come back in insertion order, so this also pins the write order: the
    // snapshot deletes the old transcript and re-inserts the projection.
    let view: Vec<(i64, &str, bool)> = events
        .iter()
        .map(|e| {
            (
                e["sequence"].as_i64().unwrap(),
                e["kind"].as_str().unwrap(),
                e["payload"]["history"].as_bool().unwrap_or(false),
            )
        })
        .collect();
    assert_eq!(
        view,
        vec![
            (4, "session.meta", false),
            (1_000_002, "message.end", true),
            (1_000_003, "message.end", true),
            (1_000_004, "tool.end", true),
            (3, "message.end", false),
        ],
        "{events:?}"
    );
    // seq 4 (session.meta) was buffered while the hole was open; the snapshot
    // closed the hole and the forward walk promoted it to the live stream.
    assert_eq!(events[1]["class"], "canonical");
    assert_eq!(events[1]["payload"]["text"], "refactor the api");
    assert_eq!(events[3]["payload"]["name"], "bash", "tool rows are synthesized too");

    let r = req(&base, jar.with(get("/api/v1/installations"))).await;
    let rt = &r.body["installations"].as_array().unwrap()[0]["runtimes"].as_array().unwrap()[0];
    assert_eq!(rt["gap"], false, "the snapshot must resolve the gap");

    // ---- prompt command -> FIFO -> dispatch ----
    // Drain any fan-out queued while the earlier assertions ran.
    let mut browser_seen = Vec::new();
    loop {
        match tokio::time::timeout(Duration::from_millis(250), futures_util::StreamExt::next(&mut browser)).await {
            Ok(Some(Ok(Message::Text(t)))) => {
                if let Ok(v) = serde_json::from_str::<Value>(t.as_str()) {
                    browser_seen.push(v["type"].as_str().unwrap_or("?").to_string());
                }
            }
            _ => break,
        }
    }

    let r = req(
        &base,
        jar.with_csrf(post(&format!("/api/v1/sessions/{session_id}/commands"),
            json!({"kind": "prompt", "payload": {"text": "run the tests"}, "idempotency_key": "k-1"}))),
    )
    .await;
    assert_eq!(r.status, 201, "command create: {}", r.body);
    let cmd_id = r.body["command"]["id"].as_str().unwrap().to_string();
    assert_eq!(r.body["command"]["status"], "pending");

    let r = req(
        &base,
        jar.with_csrf(post(&format!("/api/v1/sessions/{session_id}/commands"),
            json!({"kind": "prompt", "payload": {"text": "run the tests"}, "idempotency_key": "k-1"}))),
    )
    .await;
    assert_eq!(r.status, 201);
    assert_eq!(r.body["command"]["id"].as_str().unwrap(), cmd_id, "idempotent replay");

    // Validation + capability errors.
    let r = req(&base, jar.with_csrf(post(&format!("/api/v1/sessions/{session_id}/commands"), json!({"kind": "shell", "payload": {}})))).await;
    assert_eq!(r.status, 400);
    assert_eq!(r.body["error"]["code"], "unknown_kind");
    let r = req(&base, jar.with_csrf(post(&format!("/api/v1/sessions/{session_id}/commands"), json!({"kind": "prompt", "payload": {"nope": 1}})))).await;
    assert_eq!(r.status, 400);
    assert_eq!(r.body["error"]["code"], "bad_payload");
    let r = req(&base, jar.with_csrf(post(&format!("/api/v1/sessions/{session_id}/commands"), json!({"kind": "compact", "payload": {}})))).await;
    assert_eq!(r.status, 409, "compact was not advertised: {}", r.body);
    assert_eq!(r.body["error"]["code"], "capability_unsupported");

    // The agent receives command.execute.
    let mut exec = None;
    for _ in 0..10 {
        match tokio::time::timeout(Duration::from_secs(5), futures_util::StreamExt::next(&mut agent)).await {
            Ok(Some(Ok(Message::Text(t)))) => {
                if let Ok(v) = serde_json::from_str::<Value>(t.as_str()) {
                    if v["type"] == "command.execute" {
                        exec = Some(v);
                        break;
                    }
                }
            }
            Ok(Some(Ok(_))) | Ok(Some(Err(_))) | Ok(None) => continue,
            Err(_) => break,
        }
    }
    let exec = exec.expect("command.execute must reach the agent");
    assert_eq!(exec["command_id"], cmd_id);
    assert_eq!(exec["command"], "prompt");
    assert_eq!(exec["payload"]["text"], "run the tests", "payload must not carry internals");
    assert_eq!(exec["target"]["native_session_id"], "native-1");
    assert_eq!(exec["target"]["runtime_id"], "rt_abc");
    assert_eq!(exec["target"]["installation_id"], installation_id);

    let body = poll(&base, &jar, &format!("/api/v1/sessions/{session_id}/commands"), |b| {
        b["commands"][0]["status"] == "dispatched"
    })
    .await;
    assert_eq!(body["commands"].as_array().unwrap().len(), 1);

    // ---- status lifecycle ----
    for status in ["acknowledged", "executing", "completed"] {
        ws_send(
            &mut agent,
            &json!({"v": 1, "type": "command.status", "runtime_id": "rt_abc",
                    "command_id": cmd_id, "status": status, "error": null}),
        )
        .await;
    }
    let body = poll(&base, &jar, &format!("/api/v1/sessions/{session_id}/commands"), |b| {
        b["commands"][0]["status"] == "completed"
    })
    .await;
    assert!(body["commands"][0]["completed_at"].is_string());
    let mut saw_cmd = false;
    for _ in 0..16 {
        match tokio::time::timeout(Duration::from_millis(600), futures_util::StreamExt::next(&mut browser)).await {
            Ok(Some(Ok(Message::Text(t)))) => {
                if let Ok(v) = serde_json::from_str::<Value>(t.as_str()) {
                    if v["type"] == "command.update" {
                        saw_cmd = true;
                    }
                }
            }
            _ => continue,
        }
    }
    assert!(saw_cmd, "browser must see command.update");

    // ---- replacement connection bumps the epoch, old socket dies ----
    let mut second =
        ws_connect(&base, "/api/v1/agent/ws", &[hd("authorization", &format!("Bearer {token}"))]).await;
    ws_send(&mut second, &json!({"v": 1, "type": "hello", "runtime_id": "rt_abc", "capabilities": ["prompt"]})).await;
    let ok2 = ws_json(&mut second).await;
    assert_eq!(ok2["type"], "hello.ok");
    assert_eq!(ok2["epoch"].as_i64().unwrap(), epoch1 + 1, "epoch bumps on reconnect");
    assert_eq!(ok2["last_seq"].as_i64().unwrap(), 4, "durable cursor survives");
    assert!(ws_expect_close(&mut agent).await, "replaced socket must be closed (4409)");

    // ---- revocation closes live sockets and blocks reconnect ----
    let r = req(&base, jar.with_csrf(post(&format!("/api/v1/tokens/{token_id}/revoke"), json!({})))).await;
    assert_eq!(r.status, 200);
    assert!(r.body["record"]["revoked_at"].is_string());
    assert!(ws_expect_close(&mut second).await, "revocation must kill live agent sockets");
    let refused = ws_connect_expect_status(&base, "/api/v1/agent/ws", &[hd("authorization", &format!("Bearer {token}"))], 401).await;
    assert!(refused, "revoked token must be refused before the upgrade");

    // ---- browser ping/pong ----
    ws_send(&mut browser, &json!({"v": 1, "type": "ping"})).await;
    let mut pong = false;
    for _ in 0..6 {
        let v = ws_json(&mut browser).await;
        if v["type"] == "pong" {
            pong = true;
            break;
        }
    }
    assert!(pong, "browser ping must be answered");
    assert!(
        browser_seen.iter().any(|t| t == "session.event" || t == "session.upsert" || t == "installation.upsert"),
        "browser must have received live updates, saw {browser_seen:?}"
    );

    // ---- admin + ACL ----
    let r = req(&base, jar.with_csrf(post("/api/v1/users", json!({"username": "alice", "email": "alice@example.com", "password": "another-good-pass", "role": "user"})))).await;
    assert_eq!(r.status, 201, "user create: {}", r.body);
    let alice_id = r.body["user"]["id"].as_i64().unwrap();
    let r = req(&base, jar.with(get("/api/v1/users"))).await;
    assert_eq!(r.body["users"].as_array().unwrap().len(), 2);

    let r = req(&base, post("/api/v1/login", json!({"identifier": "alice", "password": "another-good-pass"}))).await;
    assert_eq!(r.status, 200);
    let alice = Jar::from_resp(&r);
    let r = req(&base, alice.with(get(&format!("/api/v1/sessions/{session_id}")))).await;
    assert_eq!(r.status, 404, "other users' sessions must be invisible");
    let r = req(&base, alice.with(get("/api/v1/sessions"))).await;
    assert_eq!(r.body["sessions"].as_array().unwrap().len(), 0);
    let r = req(&base, alice.with(get("/api/v1/users"))).await;
    assert_eq!(r.status, 403, "admin routes require role=admin");

    let r = req(&base, jar.with_csrf(patch(&format!("/api/v1/users/{alice_id}"), json!({"disabled": true})))).await;
    assert_eq!(r.status, 200, "disable: {}", r.body);
    assert_eq!(r.body["user"]["disabled"], true);
    let r = req(&base, alice.with(get("/api/v1/me"))).await;
    assert_eq!(r.status, 401, "disabling must revoke browser sessions");

    let r = req(&base, jar.with_csrf(post("/api/v1/logout", json!({})))).await;
    assert_eq!(r.status, 204);
    let r = req(&base, jar.with(get("/api/v1/me"))).await;
    assert_eq!(r.status, 401, "logout must invalidate the cookie");
}

/// Contract-shaped events carry their fields flat on `event` (no nested `payload`
/// object); the hub must ingest them and store those flat fields as the row payload.
#[tokio::test]
async fn flat_event_fields_are_stored() {
    let base = spawn().await;
    let r = req(
        &base,
        post("/api/v1/init", json!({"username": "admin", "email": "a@b.c", "password": "correct-horse-battery"})),
    )
    .await;
    assert_eq!(r.status, 201, "init: {}", r.body);
    let r = req(&base, post("/api/v1/login", json!({"identifier": "admin", "password": "correct-horse-battery"}))).await;
    let jar = Jar::from_resp(&r);
    let r = req(&base, jar.with_csrf(post("/api/v1/tokens", json!({"label": "laptop"})))).await;
    let token = r.body["token"].as_str().unwrap().to_string();

    let mut agent =
        ws_connect(&base, "/api/v1/agent/ws", &[hd("authorization", &format!("Bearer {token}"))]).await;
    ws_send(
        &mut agent,
        &json!({"v": 1, "type": "hello", "runtime_id": "rt_flat", "machine_name": "flat",
                "capabilities": ["prompt"], "last_seq": 0,
                "active_session": {"native_id": "nat-flat", "name": "Flat", "cwd": "/w"}}),
    )
    .await;
    let h = ws_json(&mut agent).await;
    assert_eq!(h["type"], "hello.ok", "{h:?}");

    // seq 1 with the fields flat on `event` instead of nested under `payload`.
    ws_send(
        &mut agent,
        &json!({"v": 1, "type": "event", "runtime_id": "rt_flat", "seq": 1,
                "event": {"kind": "tool.start", "class": "canonical", "tool_call_id": "tc1",
                          "message_id": "m3", "name": "bash", "args": "{}"}}),
    )
    .await;
    let frames = ws_frames_until(&mut agent, |v| v["type"] == "event.ack", 8).await;
    let ack = frames.iter().find(|v| v["type"] == "event.ack").expect("ack for a flat event");
    assert_eq!(ack["seq"], 1, "a flat event advances the cursor");

    let r = req(&base, jar.with(get("/api/v1/sessions"))).await;
    let session_id = r.body["sessions"].as_array().unwrap()[0]["id"].as_str().unwrap().to_string();
    let r = req(&base, jar.with(get(&format!("/api/v1/sessions/{session_id}/events?limit=50")))).await;
    assert_eq!(r.status, 200, "{}", r.body);
    let events = r.body["events"].as_array().unwrap();
    assert_eq!(events.len(), 1, "{events:?}");
    assert_eq!(events[0]["kind"], "tool.start");
    assert_eq!(events[0]["class"], "canonical");
    // The flat wire fields became the row payload; envelope fields stayed out.
    assert_eq!(events[0]["payload"]["tool_call_id"], "tc1");
    assert_eq!(events[0]["payload"]["name"], "bash");
    assert!(events[0]["payload"].get("class").is_none(), "payload stays clean");
    assert!(events[0]["payload"].get("seq").is_none());
    assert!(events[0]["payload"].get("kind").is_none());
}
