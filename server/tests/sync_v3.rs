//! Sync v3 contract suite. Tests are named after the incident they lock
//! (bugNN - regression locks, they must also pass against the pre-v3
//! behavior they were born from) or the v3 rule they establish (g3_ - the
//! new contract: gauges are first-class frames, arrival order is never a
//! clock, presence dies with its connection).

use futures_util::{SinkExt, StreamExt};
use serde_json::{Value, json};
use tokio::net::TcpListener;
use tokio_tungstenite::connect_async;
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;

type Ws = tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>>;

struct Fix {
    base: String,
    root: Jar,
    ws: Ws,
    sid: String,
    st: pi_hub_server::AppState,
    db: std::path::PathBuf,
    token: String,
}

async fn fixture(rt: &str, native: &str) -> Fix {
    let dir = std::env::temp_dir().join(format!("pihub-v3-{}", uuidish()));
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
    let app = pi_hub_server::router(st.clone()).into_make_service_with_connect_info::<std::net::SocketAddr>();
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move { axum::serve(listener, app).await.unwrap(); });
    let base = format!("http://{addr}");

    let (s, _, _) = req_c(&base, "POST", "/api/v1/init", Some(json!({"username":"root","email":"r@t.l","password":"R00t-Pass!"}))).await;
    assert!(s == 201 || s == 409);
    let root = login(&base, "root", "R00t-Pass!").await;
    let (_, tok, _) = req_c0(&base, "POST", "/api/v1/tokens", Some(json!({"label":"t"})), &root).await;
    let mut ws = agent_ws(&base, &tok["token"].as_str().unwrap().to_string()).await;
    hello_ok(&mut ws, rt, native).await;
    let (_, sess) = req(&base, "GET", "/api/v1/sessions", None, Some(&root), None).await;
    let sid = sess["sessions"][0]["id"].as_str().unwrap().to_string();
    Fix { base, root, ws, sid, st, db, token: tok["token"].as_str().unwrap().to_string() }
}

fn uuidish() -> u64 {
    use std::time::{SystemTime, UNIX_EPOCH};
    SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos() as u64 ^ ((std::process::id() as u64) << 17)
}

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
    fn csrf(&self) -> Option<String> {
        self.csrf.clone()
    }
    fn header(&self) -> Option<String> {
        self.session
            .as_ref()
            .map(|s| format!("hub_session={s}; hub_csrf={}", self.csrf.clone().unwrap_or_default()))
    }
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


/// POST returning JSON *and* cookies helper (for token creation on behalf of a user).
async fn req_c0(base: &str, method: &str, path: &str, body: Option<Value>, jar: &Jar) -> (u16, Value, Vec<String>) {
    let (s, v) = req(base, method, path, body, Some(jar), None).await;
    (s, v, Vec::new())
}

async fn login(base: &str, user: &str, pass: &str) -> Jar {
    let (s, _, c) = req_c(base, "POST", "/api/v1/login", Some(json!({"identifier":user,"password":pass}))).await;
    assert_eq!(s, 200, "login {user} -> {s}");
    Jar::from_resp(&c)
}

async fn agent_ws(base: &str, token: &str) -> Ws {
    let url = format!("{base}/api/v1/agent/ws").replace("http://", "ws://");
    let mut r = url.into_client_request().unwrap();
    r.headers_mut().insert("authorization", format!("Bearer {token}").parse().unwrap());
    let (ws, _) = connect_async(r).await.expect("agent ws");
    ws
}

async fn hello_ok(ws: &mut Ws, runtime_id: &str, native_id: &str) {
    ws.send(Message::Text(
        json!({
            "v":1,"type":"hello","runtime_id":runtime_id,"machine_name":"box","pi_version":"t",
            "extension_version":"t","capabilities":["prompt","interrupt"],"last_seq":0,
            "active_session":{"native_id":native_id,"name":"n","cwd":"/w"}
        })
        .to_string()
        .into(),
    ))
    .await
    .unwrap();
    for _ in 0..15 {
        match tokio::time::timeout(std::time::Duration::from_secs(5), ws.next()).await {
            Ok(Some(Ok(Message::Text(t)))) => {
                let v: Value = serde_json::from_str(&t).unwrap();
                if v["type"] == "hello.ok" {
                    return;
                }
            }
            _ => break,
        }
    }
    panic!("no hello.ok");
}

async fn send_frame(ws: &mut Ws, f: Value) {
    ws.send(Message::Text(f.to_string().into())).await.unwrap();
}

async fn send_state(ws: &mut Ws, rt: &str, native: &str, seq: i64, payload: Value) {
    send_frame(
        ws,
        json!({"v":1,"type":"event","runtime_id":rt,"seq":seq,
            "session":{"native_id":native,"model":"t","context_used":1,"context_max":2},
            "event":{"kind":"agent.state","class":"presence","payload":payload}}),
    )
    .await;
}

async fn session_of(f: &Fix) -> Value {
    let (_, v) = req(&f.base, "GET", "/api/v1/sessions", None, Some(&f.root), None).await;
    v["sessions"]
        .as_array()
        .unwrap()
        .iter()
        .find(|s| s["id"] == json!(f.sid))
        .cloned()
        .unwrap_or(Value::Null)
}

async fn wait_busy(f: &Fix, want: bool) -> bool {
    for _ in 0..40 {
        if session_of(f).await.get("busy").cloned().unwrap_or(Value::Null) == json!(want) {
            return true;
        }
        tokio::time::sleep(std::time::Duration::from_millis(100)).await;
    }
    false
}

// --------------------------------------------------------------- incidents ----

/// bug50: a TEXT busy_stamp outranks every integer under SQLite affinity and
/// wedges the gauge forever. Non-numeric stamps must never apply; a later
/// integer stamp must still win.
#[tokio::test]
async fn bug50_text_stamp_cannot_wedge_busy() {
    let mut f = fixture("rt_50", "n50").await;
    send_state(&mut f.ws, "rt_50", "n50", 1, json!({"busy":true,"stamp":100})).await;
    assert!(wait_busy(&f, true).await, "baseline busy");

    send_state(&mut f.ws, "rt_50", "n50", 2, json!({"busy":false,"stamp":"soon"})).await;
    send_state(&mut f.ws, "rt_50", "n50", 3, json!({"busy":false,"stamp":"999"})).await;
    tokio::time::sleep(std::time::Duration::from_millis(400)).await;
    assert_eq!(session_of(&f).await["busy"], json!(true), "text stamps must not apply");

    send_state(&mut f.ws, "rt_50", "n50", 4, json!({"busy":false,"stamp":150})).await;
    assert!(wait_busy(&f, false).await, "integer stamp must still land");
}

/// bug48 (server half): nothing generates while nobody is connected, so a
/// boot over an old file must reset presence gauges to idle.
#[tokio::test]
async fn bug48_boot_sweep_resets_presence() {
    let mut f = fixture("rt_48", "n48").await;
    send_state(&mut f.ws, "rt_48", "n48", 1, json!({"busy":true,"stamp":5})).await;
    assert!(wait_busy(&f, true).await);
    f.ws.close(None).await.ok();

    let cfg = pi_hub_server::Config {
        web_dist_path: std::path::PathBuf::from("/nonexistent"),
        database_url: format!("sqlite://{}?mode=rwc", f.db.display()),
        max_conn: 1,
        backup_interval_secs: 0,
        ..Default::default()
    };
    let st2 = pi_hub_server::AppState::build(cfg).await.unwrap();
    let busy: i64 = sqlx::query_scalar("SELECT COALESCE(busy,0) FROM sessions WHERE id=?1")
        .bind(&f.sid)
        .fetch_one(&st2.pool)
        .await
        .unwrap();
    assert_eq!(busy, 0, "boot sweep must reset presence");
    st2.pool.close().await;
}

/// g3 (bug48 made structural): presence is a live signal - when the
/// connection carrying it dies, the gauge dies with it. No frozen
/// "generating" ghosts waiting for the next boot.
#[tokio::test]
async fn g3_detach_kills_presence() {
    let mut f = fixture("rt_det", "ndet").await;
    send_state(&mut f.ws, "rt_det", "ndet", 1, json!({"busy":true,"stamp":9})).await;
    assert!(wait_busy(&f, true).await);
    f.ws.close(None).await.unwrap();
    assert!(wait_busy(&f, false).await, "detach must clear presence gauges");
}

/// bug51: the queue digest is LWW by stamp, never by arrival. A stale stamp
/// arriving after a newer one (the flap case) must not resurrect the old
/// digest, and the cold-reader replay must serve the newest.
#[tokio::test]
async fn bug51_queue_digest_is_stamp_ordered_both_ways() {
    let mut f = fixture("rt_q", "nq").await;
    send_state(&mut f.ws, "rt_q", "nq", 1, json!({"busy":true,"stamp":1})).await;
    assert!(wait_busy(&f, true).await);

    async fn send_q(ws: &mut Ws, seq: i64, digest: &str, stamp: i64) {
        send_frame(
            ws,
            json!({"v":1,"type":"event","runtime_id":"rt_q","seq":seq,
                "session":{"native_id":"nq","model":"t","context_used":1,"context_max":2},
                "event":{"kind":"agent.queue","class":"intermediate",
                    "payload":{"digest":digest,"steering":[],"follow_up":[],"api":0,"stamp":stamp}}}),
        )
        .await;
    }
    send_q(&mut f.ws, 2, "NEW", 10).await;
    tokio::time::sleep(std::time::Duration::from_millis(300)).await;
    send_q(&mut f.ws, 3, "ANCIENT", 5).await; // late arrival, older stamp
    tokio::time::sleep(std::time::Duration::from_millis(300)).await;

    let (_, evs) = req(&f.base, "GET", &format!("/api/v1/sessions/{}/events", f.sid), None, Some(&f.root), None).await;
    let digests: Vec<String> = evs["events"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|e| e["kind"] == json!("agent.queue"))
        .filter_map(|e| e["payload"]["digest"].as_str().map(String::from))
        .collect();
    assert!(digests.iter().any(|d| d == "NEW"), "newest digest must replay: {digests:?}");
    assert!(!digests.iter().any(|d| d == "ANCIENT"), "stale stamp must not overwrite: {digests:?}");
}

/// g3: gauges are their own frame type - not smuggled event kinds.
#[tokio::test]
async fn g3_gauge_frame_updates_busy() {
    let mut f = fixture("rt_g", "ng").await;
    send_frame(&mut f.ws, json!({"v":1,"type":"gauge","runtime_id":"rt_g",
        "session":{"native_id":"ng"},"key":"busy","stamp":123,"payload":{"busy":true}})).await;
    assert!(wait_busy(&f, true).await, "gauge frame must set busy");

    send_frame(&mut f.ws, json!({"v":1,"type":"gauge","runtime_id":"rt_g",
        "session":{"native_id":"ng"},"key":"busy","stamp":124,"payload":{"busy":false}})).await;
    assert!(wait_busy(&f, false).await, "newer stamp must clear busy");
}

/// g3: a gauge without a numeric stamp is invalid input - rejected, logged,
/// connection stays up. (bug50 started with exactly this input.)
#[tokio::test]
async fn g3_gauge_requires_numeric_stamp() {
    let mut f = fixture("rt_gs", "ngs").await;
    send_frame(&mut f.ws, json!({"v":1,"type":"gauge","runtime_id":"rt_gs",
        "session":{"native_id":"ngs"},"key":"busy","stamp":"tomorrow","payload":{"busy":true}})).await;
    tokio::time::sleep(std::time::Duration::from_millis(400)).await;
    assert_eq!(session_of(&f).await["busy"], json!(false), "non-numeric stamp must not apply");

    send_frame(&mut f.ws, json!({"v":1,"type":"gauge","runtime_id":"rt_gs",
        "session":{"native_id":"ngs"},"key":"busy","stamp":5,"payload":{"busy":true}})).await;
    assert!(wait_busy(&f, true).await, "socket must survive bad input");
}

/// g3: unknown gauge keys are dropped, not stored, not projected.
#[tokio::test]
async fn g3_unknown_gauge_keys_are_dropped() {
    let mut f = fixture("rt_uk", "nuk").await;
    send_frame(&mut f.ws, json!({"v":1,"type":"gauge","runtime_id":"rt_uk",
        "session":{"native_id":"nuk"},"key":"mood","stamp":1,"payload":{"v":"sunshine"}})).await;
    tokio::time::sleep(std::time::Duration::from_millis(300)).await;
    assert_eq!(session_of(&f).await["busy"], json!(false));

    send_frame(&mut f.ws, json!({"v":1,"type":"gauge","runtime_id":"rt_uk",
        "session":{"native_id":"nuk"},"key":"busy","stamp":2,"payload":{"busy":true}})).await;
    assert!(wait_busy(&f, true).await);
}

/// g3 tie rule: equal stamps take the newest arrival (clock collisions
/// prefer freshest information; resends are idempotent either way).
#[tokio::test]
async fn g3_equal_stamps_take_newest_arrival() {
    let mut f = fixture("rt_tie", "ntie").await;
    send_state(&mut f.ws, "rt_tie", "ntie", 1, json!({"busy":true,"stamp":50})).await;
    assert!(wait_busy(&f, true).await);
    send_state(&mut f.ws, "rt_tie", "ntie", 2, json!({"busy":false,"stamp":50})).await; // tie
    assert!(wait_busy(&f, false).await, "ties must go to newest arrival");
}

/// bug42 class, server half: hint persistence is a convenience. Sweeping
/// hints must leave every canonical row intact.
#[tokio::test]
async fn bug42_hint_sweep_never_touches_history() {
    let mut f = fixture("rt_h", "nh").await;
    send_frame(&mut f.ws, json!({"v":1,"type":"event","runtime_id":"rt_h","seq":1,
        "session":{"native_id":"nh","model":"t","context_used":1,"context_max":2},
        "event":{"kind":"message.delta","class":"intermediate","payload":{"message_id":"m1","block":"text","text":"partial "}}})).await;
    send_frame(&mut f.ws, json!({"v":1,"type":"event","runtime_id":"rt_h","seq":2,
        "session":{"native_id":"nh","model":"t","context_used":1,"context_max":2},
        "event":{"kind":"message.end","class":"canonical","payload":{"message_id":"m1","role":"assistant","text":"partial final"}}})).await;
    tokio::time::sleep(std::time::Duration::from_millis(500)).await;

    // retention an hour into the future: every hint is "old", history is not
    f.st.cfg.retention_hours = -1;
    pi_hub_server::events::retention_prune(&f.st).await;

    let (_, evs) = req(&f.base, "GET", &format!("/api/v1/sessions/{}/events", f.sid), None, Some(&f.root), None).await;
    let kinds: Vec<String> = evs["events"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|e| e["kind"].as_str().map(String::from))
        .collect();
    assert!(kinds.iter().any(|k| k == "message.end"), "history must survive: {kinds:?}");
    assert!(!kinds.iter().any(|k| k == "message.delta"), "hints swept: {kinds:?}");
}

/// bug55 class: oversized tool args ride the wire as structured JSON and
/// must arrive whole - transport may cap strings, never slice syntax.
#[tokio::test]
async fn bug55_large_args_stay_valid_json() {
    let big = "x".repeat(50_000);
    let mut f = fixture("rt_args", "nargs").await;
    send_frame(&mut f.ws, json!({"v":1,"type":"event","runtime_id":"rt_args","seq":1,
        "session":{"native_id":"nargs","model":"t","context_used":1,"context_max":2},
        "event":{"kind":"tool.start","class":"canonical","payload":{"tool_call_id":"t1","name":"bash","args":{"command": format!("echo {big}")}}}})).await;
    tokio::time::sleep(std::time::Duration::from_millis(600)).await;
    let (_, evs) = req(&f.base, "GET", &format!("/api/v1/sessions/{}/events", f.sid), None, Some(&f.root), None).await;
    let tool = evs["events"]
        .as_array()
        .unwrap()
        .iter()
        .find(|e| e["kind"] == json!("tool.start"))
        .cloned()
        .expect("tool.start must be stored");
    assert!(tool["payload"]["args"].is_object(), "args stay structured: {:?}", &tool["payload"]["args"]);
}

// ---------------------------------------------------------------------------
// resume & session-switch presence (ledger #77)
// ---------------------------------------------------------------------------

async fn hello2(ws: &mut Ws, runtime_id: &str, active: Value) {
    ws.send(Message::Text(
        json!({
            "v":1,"type":"hello","runtime_id":runtime_id,"machine_name":"box","pi_version":"t",
            "extension_version":"t","capabilities":["prompt","interrupt"],"last_seq":0,
            "active_session":active
        })
        .to_string()
        .into(),
    ))
    .await
    .unwrap();
    for _ in 0..15 {
        match tokio::time::timeout(std::time::Duration::from_secs(5), ws.next()).await {
            Ok(Some(Ok(Message::Text(t)))) => {
                let v: Value = serde_json::from_str(&t).unwrap();
                if v["type"] == "hello.ok" {
                    return;
                }
            }
            _ => break,
        }
    }
    panic!("no hello.ok");
}

async fn busy_of(f: &Fix, native: &str) -> Option<i64> {
    sqlx::query_scalar::<_, Option<i64>>("SELECT busy FROM sessions WHERE native_id = ?1")
        .bind(native)
        .fetch_optional(&f.st.pool)
        .await
        .ok()
        .flatten()
        .flatten()
}

#[tokio::test]
async fn bug_resume_switch_retires_busy_ghost() {
    // /resume in a live pi restarts the worker with the SAME runtime id and a
    // new active session. The abandoned session's busy must retire at that
    // hello - a "generating" badge on a session pi left mid-turn is a lie.
    let mut f = fixture("rt_sw", "nat_old").await;
    send_state(&mut f.ws, "rt_sw", "nat_old", 1, json!({"busy":true,"stamp":50})).await;
    assert!(wait_busy(&f, true).await);

    let mut ws2 = agent_ws(&f.base, &f.token).await;
    hello2(&mut ws2, "rt_sw", json!({"native_id":"nat_new","name":"n","cwd":"/w"})).await;

    for _ in 0..40 {
        if busy_of(&f, "nat_old").await == Some(0) {
            return;
        }
        tokio::time::sleep(std::time::Duration::from_millis(100)).await;
    }
    panic!("switching sessions must retire the old session's busy gauge");
}

#[tokio::test]
async fn bug_resume_folds_predecessor_at_hello() {
    // A resume hello that names its predecessor's file must archive it and
    // link the child - before any events flow, so the superseded row leaves
    // the live list the same moment the resumed session appears.
    let mut f = fixture("rt_p", "nat_p").await;
    sqlx::query("UPDATE sessions SET native_path = '/s/p.jsonl' WHERE id = ?1")
        .bind(&f.sid)
        .execute(&f.st.pool)
        .await
        .unwrap();

    let mut ws2 = agent_ws(&f.base, &f.token).await;
    hello2(
        &mut ws2,
        "rt_c",
        json!({"native_id":"nat_c","name":"n","cwd":"/w",
               "path":"/s/c.jsonl","continued_from_path":"/s/p.jsonl"}),
    )
    .await;

    for _ in 0..40 {
        let archived: Option<i64> = sqlx::query_scalar(
            "SELECT archived FROM sessions WHERE native_id = 'nat_p'",
        )
        .fetch_optional(&f.st.pool)
        .await
        .unwrap_or(None);
        let linked: Option<i64> = sqlx::query_scalar(
            "SELECT continued_from IS NOT NULL FROM sessions WHERE native_id = 'nat_c'",
        )
        .fetch_optional(&f.st.pool)
        .await
        .unwrap_or(None);
        if archived == Some(1) && linked == Some(1) {
            return;
        }
        tokio::time::sleep(std::time::Duration::from_millis(100)).await;
    }
    let dump: Vec<(String, Option<String>, i64, Option<String>)> = sqlx::query_as(
        "SELECT native_id, native_path, archived, continued_from FROM sessions",
    )
    .fetch_all(&f.st.pool)
    .await
    .unwrap();
    panic!("resume must archive predecessor and link child; db: {dump:?}");
}

#[tokio::test]
async fn bug_detach_clears_unclaimed_headless_presence() {
    // pi -p publishes busy without ever claiming active_runtime_id; presence
    // must still die at detach. The sweep is publisher-driven, not link-driven.
    let mut f = fixture("rt_h", "nat_h").await;
    send_state(&mut f.ws, "rt_h", "nat_h", 1, json!({"busy":true,"stamp":70})).await;
    assert!(wait_busy(&f, true).await);
    sqlx::query("UPDATE sessions SET active_runtime_id = NULL WHERE id = ?1")
        .bind(&f.sid)
        .execute(&f.st.pool)
        .await
        .unwrap();
    f.ws.close(None).await.unwrap();
    assert!(
        wait_busy(&f, false).await,
        "detach must clear presence even without the active-runtime link"
    );
}
