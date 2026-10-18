//! Chain sync v2 (docs/sync-diff-design.md): git-style fast-forward entry
//! application.
//!
//! The durable transcript of a session is the chain of pi session entries
//! (id + parentId), pushed fast-forward onto the stored ref
//! (`sessions.tip_entry_id`). Live streaming rows stay (they drive typing
//! indicators and command tags) but chain application supersedes them; the
//! web hides superseded rows and receives `replaces` hints on the fanout.
//!
//! Rules that make this non-deadlocking (unlike the snapshot machinery it
//! replaces):
//! - A push applies only if `base == current tip` (or both null). Anything
//!   else is a rejection carrying the server tip; the client renegotiates by
//!   walking parent ids. There is no held cursor and no retry loop.
//! - Insert is idempotent per (session, entry_id): a re-pushed range is a
//!   no-op that still acks.
//! - A push from base=null is a chain (re)initialization: every prior
//!   content row (live or old chain) is superseded, never deleted.

use serde_json::{json, Value};
use sqlx::SqlitePool;

use crate::events::fanout_row;
use crate::model::EventClass;
use crate::state::AppState;

pub const CHAIN_CONTENT_KINDS: &str = "'message.end','tool.end','session.compact'";

/// One entry of a `chain.push` frame.
#[derive(Debug, Clone, serde::Deserialize)]
pub struct ChainEntryIn {
    pub entry_id: String,
    #[serde(default)]
    pub parent_id: Option<String>,
    /// Wire event kind the payload maps to: message.end | tool.end | session.compact.
    pub kind: String,
    #[serde(default)]
    pub payload: Value,
}

/// `chain.have` negotiation frame: candidate ids, client's tip-first order.
#[derive(Debug, Clone, serde::Deserialize)]
pub struct ChainHaveIn {
    pub runtime_id: String,
    pub native_id: String,
    #[serde(default)]
    pub ids: Vec<String>,
}

#[derive(Debug, Clone, serde::Deserialize)]
pub struct ChainPushIn {
    pub runtime_id: String,
    pub native_id: String,
    #[serde(default)]
    pub base: Option<String>,
    #[serde(default)]
    pub entries: Vec<ChainEntryIn>,
}

#[derive(Debug)]
pub enum ApplyOutcome {
    /// Chunk applied; tip is the new ref. `replaced` are live message_ids /
    /// tool_call_ids whose rows were superseded by these entries.
    Applied { tip: String, count: i64, replaced: Vec<String> },
    /// base != tip. Renegotiate; the client must walk its parent ids.
    NotFastForward { server_tip: Option<String> },
    /// Entry kind not in the chain vocabulary, or an entry whose payload
    /// does not match its kind.
    BadEntry(String),
}

fn chain_seq_band() -> i64 {
    // Chain rows are server-synthesized like snapshot rows: their
    // (runtime_id, sequence) lives above every live sequence so the UNIQUE
    // index never collides with the transport stream.
    crate::events::SNAPSHOT_SEQ_BAND
}

/// Highest sequence already used by chain rows for this runtime, or the band
/// floor. Chain sequence is transport-irrelevant (never acked).
async fn chain_seq_next(tx: &mut sqlx::Transaction<'_, sqlx::Sqlite>, runtime_id: &str) -> Result<i64, sqlx::Error> {
    let v: Option<i64> = sqlx::query_scalar(
        "SELECT MAX(sequence) FROM session_events WHERE runtime_id = ?1 AND sequence >= ?2",
    )
    .bind(runtime_id)
    .bind(chain_seq_band())
    .fetch_optional(&mut **tx)
    .await?;
    // sqlx/sqlite can surface an empty MAX as Some(0): anything below the
    // band floor restarts at the floor, never at 1 (which would collide with
    // live transport sequences and silently drop chain rows via OR IGNORE).
    let next = match v {
        Some(x) if x >= chain_seq_band() => x + 1,
        _ => chain_seq_band() + 1,
    };
    Ok(next)
}

/// Fast-forward apply of one push chunk. Callers hold no lock; SQLite
/// serializes the transaction.
pub async fn apply_push(
    st: &AppState,
    installation_id: &str,
    session_id: &str,
    push: &ChainPushIn,
) -> Result<ApplyOutcome, sqlx::Error> {
    for e in &push.entries {
        if !matches!(e.kind.as_str(), "message.end" | "tool.end" | "session.compact") {
            return Ok(ApplyOutcome::BadEntry(e.kind.clone()));
        }
    }

    let reinit = push.base.is_none();

    // Whole-chunk transaction: entries, supersede, and the ref advance either
    // all commit or none do. A crash mid-chunk could otherwise strand the ref
    // between entries (the exact class of inconsistency chains must not have).
    let mut tx = st.pool.begin().await?;

    let (tip,): (Option<String>,) = sqlx::query_as(
        "SELECT tip_entry_id FROM sessions WHERE id = ?1",
    )
    .bind(session_id)
    .fetch_one(&mut *tx)
    .await?;

    if !push.entries.is_empty() {
        if let Some(last) = push.entries.last() {
            if tip.as_deref() == Some(last.entry_id.as_str()) {
                // Lost-ack resend: fully applied already; ack idempotently.
                return Ok(ApplyOutcome::Applied {
                    tip: last.entry_id.clone(),
                    count: 0,
                    replaced: Vec::new(),
                });
            }
        }
    }
    if push.base.is_some() && push.base != tip {
        return Ok(ApplyOutcome::NotFastForward { server_tip: tip });
    }
    if push.base.is_none() && tip.is_some() {
        // A base=null push against a non-null ref is only sane during an
        // explicit chain reset (the reset nulls the tip before asking).
        return Ok(ApplyOutcome::NotFastForward { server_tip: tip });
    }

    let mut replaced: Vec<String> = Vec::new();
    let mut last: Option<String> = tip.clone();

    if reinit {
      // Supersede every row of the previous generation, including live
      // tool.start rows: chain tool.end carries args itself, and an orphan
      // start renders as a never-ending "running" stub pinned to the wrong
      // place. Ids of every superseded row ride the fanout so live browsers
      // drop their streamed items.
      let old: Vec<(Option<String>, Option<String>)> = sqlx::query_as(
        "SELECT message_id, tool_call_id FROM session_events
          WHERE session_id = ?1 AND superseded = 0
            AND (kind IN ('message.end','tool.end','session.compact','message.start','tool.start')
                 OR entry_id IS NOT NULL)",
      )
      .bind(session_id)
      .fetch_all(&mut *tx)
      .await?;
      replaced.extend(old.into_iter().flat_map(|(a, b)| [a, b].into_iter().flatten()));
      sqlx::query(
        "UPDATE session_events SET superseded = 1
          WHERE session_id = ?1 AND superseded = 0
            AND (kind IN ('message.end','tool.end','session.compact','message.start','tool.start')
                 OR entry_id IS NOT NULL)",
      )
      .bind(session_id)
      .execute(&mut *tx)
      .await?;
    }

    let mut seq = chain_seq_next(&mut tx, &push.runtime_id).await?;
    let mut inserted = 0i64;
    let mut applied: Vec<(i64, i64, String, Value)> = Vec::new();
    for e in &push.entries {
        let payload = normalize_payload(&e.kind, &e.entry_id, &e.payload);
        let message_id = payload.get("message_id").and_then(|v| v.as_str()).map(String::from);
        let tool_call_id = payload.get("tool_call_id").and_then(|v| v.as_str()).map(String::from);
        let rows = sqlx::query(
            "INSERT OR IGNORE INTO session_events
               (session_id, runtime_id, sequence, kind, class, payload, entry_id, parent_id, message_id, tool_call_id)
             VALUES (?1, ?2, ?3, ?4, 'canonical', ?5, ?6, ?7, ?8, ?9)",
        )
        .bind(session_id)
        .bind(&push.runtime_id)
        .bind(seq)
        .bind(&e.kind)
        .bind(payload.to_string())
        .bind(&e.entry_id)
        .bind(&e.parent_id)
        .bind(&message_id)
        .bind(&tool_call_id)
        .execute(&mut *tx)
        .await?;
        if rows.rows_affected() == 0 {
            // Entry already stored - possibly a corpse of some reset's
            // supersede sweep. The chain claims its entries: revive the row,
            // or a reinit re-push (resync, second runtime) would leave the
            // whole history hidden with nothing left to insert.
            sqlx::query(
                "UPDATE session_events SET superseded = 0, payload = ?1
                  WHERE session_id = ?2 AND entry_id = ?3 AND superseded = 1",
            )
            .bind(payload.to_string())
            .bind(session_id)
            .bind(&e.entry_id)
            .execute(&mut *tx)
            .await?;
        } else {
            inserted += 1;
            let row_id: Option<i64> = sqlx::query_scalar(
                "SELECT id FROM session_events WHERE session_id = ?1 AND entry_id = ?2",
            )
            .bind(session_id)
            .bind(&e.entry_id)
            .fetch_optional(&mut *tx)
            .await?;
            applied.push((
                row_id.unwrap_or(0),
                seq,
                e.kind.clone(),
                normalize_payload(&e.kind, &e.entry_id, &e.payload),
            ));
            seq += 1;
        }
        last = Some(e.entry_id.clone());
    }

    // Non-reinit: supersede live streaming rows the inserted entries now
    // cover: ended content rows and the streamed message.start scratch rows
    // whose message ids just got finalized. tool.start rows survive (chain
    // tool.end rows carry no args). Live rows for still-streaming messages
    // use message ids absent from `replaced`, so in-flight output is
    // untouched. Worst case a just-ended live row is hidden a moment before
    // its chain twin lands - a visual no-op, self-healing by design.
// tool.start is claimed too: chain tool.end carries args itself, and keeping the
// live start would pin the card to the turn's head instead of the chain order.
    if !reinit && inserted > 0 {
      let old: Vec<(Option<String>, Option<String>)> = sqlx::query_as(
        "SELECT message_id, tool_call_id FROM session_events
          WHERE session_id = ?1 AND entry_id IS NULL AND superseded = 0
            AND kind IN ('message.end','tool.end','session.compact')",
      )
      .bind(session_id)
      .fetch_all(&mut *tx)
      .await?;
      let msg_ids: Vec<String> = old.iter().filter_map(|(m, _)| m.clone()).collect();
      if !old.is_empty() {
        replaced.extend(old.into_iter().flat_map(|(a, b)| [a, b].into_iter().flatten()));
        sqlx::query(
          "UPDATE session_events SET superseded = 1
            WHERE session_id = ?1 AND entry_id IS NULL AND superseded = 0
              AND kind IN ('message.end','tool.end','session.compact','tool.start')",
        )
        .bind(session_id)
        .execute(&mut *tx)
        .await?;
      }
      if !msg_ids.is_empty() {
        let placeholders = vec!["?"; msg_ids.len()].join(",");
        let sql = format!(
          "UPDATE session_events SET superseded = 1
            WHERE session_id = ?1 AND entry_id IS NULL AND superseded = 0
              AND kind = 'message.start' AND message_id IN ({placeholders})"
        );
        let mut q = sqlx::query(&sql).bind(session_id);
        for id in &msg_ids {
          q = q.bind(id.clone());
        }
        q.execute(&mut *tx).await?;
      }
    }

    let new_tip = last.unwrap_or_default();
    if !push.entries.is_empty() || reinit {
        let count: i64 = sqlx::query_scalar(
            "SELECT COUNT(*) FROM session_events
              WHERE session_id = ?1 AND entry_id IS NOT NULL AND superseded = 0",
        )
        .bind(session_id)
        .fetch_one(&mut *tx)
        .await?;
        sqlx::query("UPDATE sessions SET tip_entry_id = ?1, entry_count = ?2, chain_mode = 1 WHERE id = ?3")
            .bind(if new_tip.is_empty() { None } else { Some(new_tip.clone()) })
            .bind(count)
            .bind(session_id)
            .execute(&mut *tx)
            .await?;
        // New content means the session lives again (erased sessions re-pop).
        sqlx::query("UPDATE sessions SET archived = 0 WHERE id = ?1 AND archived = 1")
            .bind(session_id)
            .execute(&mut *tx)
            .await?;
    }
    tx.commit().await?;

    // Fan out the applied entries so live browsers replace their streamed
    // scratch rows with the durable chain rows. A settle push goes as ONE
    // batched frame: the rows share a single `replaces` list, and applying
    // them one by one lets a later row delete an item an earlier row rebuilt
    // (tools vanished straight out of live transcripts). Huge pushes (chain
    // reinit) keep the per-row path - browsers rebuild those from the window.
    const BATCH_FANOUT_MAX: usize = 64;
    if !replaced.is_empty() {
        for entry in applied.iter_mut() {
            if let Some(obj) = entry.3.as_object_mut() {
                obj.insert("replaces".into(), json!(replaced));
            }
        }
    }
    if !applied.is_empty() && applied.len() <= BATCH_FANOUT_MAX {
        let rows: Vec<Value> = applied
            .iter()
            .map(|(row_id, row_seq, kind, payload)| {
                json!({
                    "id": row_id,
                    "session_id": session_id,
                    "sequence": row_seq,
                    "kind": kind,
                    "class": "canonical",
                    "payload": payload,
                    "created_at": crate::db::now_ts(),
                })
            })
            .collect();
        let (row_id, row_seq, kind, head_payload) = applied.into_iter().next().unwrap();
        crate::events::fanout_row_batched(
            st,
            session_id,
            row_id,
            row_seq,
            &kind,
            EventClass::Canonical,
            &head_payload,
            Some(rows),
        )
        .await;
    } else {
        for (row_id, row_seq, kind, payload) in applied {
            fanout_row(st, session_id, row_id, row_seq, &kind, EventClass::Canonical, &payload).await;
        }
    }
    if !push.entries.is_empty() || reinit {
        tracing::info!(
            session_id,
            runtime_id = %push.runtime_id,
            installation_id,
            entries = push.entries.len(),
            inserted,
            reinit,
            "chain push applied"
        );
        // Consumed remote prompts: a user entry whose text matches a dispatched
        // prompt command is the proof pi took it (chain payloads carry no
        // command_id, so text equality is the join). Replayed pushes complete
        // stale commands too — the message was demonstrably consumed.
        if inserted > 0 {
            for e in &push.entries {
                if e.kind == "message.end" && e.payload.get("role").and_then(|v| v.as_str()) == Some("user") {
                    if let Some(t) = e.payload.get("text").and_then(|v| v.as_str()) {
                        crate::dispatch::complete_prompt_by_text(st, session_id, t).await;
                    }
                }
            }
        }
        // Resume continuation: pi --resume forks a NEW session file that keeps
        // the parent's entry ids. On first sync (reinit), find that parent —
        // same installation and cwd, sharing at least one entry id — archive
        // it and record the link. One live row per conversation, no data lost.
        if inserted > 0 && reinit {
            link_continuation(st, installation_id, session_id).await;
        }
        crate::http::broadcast_session(st, session_id).await;
    }
    Ok(ApplyOutcome::Applied {
        tip: new_tip,
        count: inserted,
        replaced,
    })
}

/// Adopt the predecessor of a freshly-registered chain session. pi --resume
/// forks a new file whose entries keep the parent's ids, so any shared entry
/// id between two same-cwd sessions proves continuation (normal forks do not
/// share entries — new ids are random uuids). The parent is archived, never
/// deleted; the child records `continued_from`.
async fn link_continuation(st: &AppState, installation_id: &str, session_id: &str) {
    let cwd: Option<String> = sqlx::query_scalar("SELECT cwd FROM sessions WHERE id = ?1")
        .bind(session_id)
        .fetch_optional(&st.pool)
        .await
        .unwrap_or_default();
    let Some(cwd) = cwd.filter(|c| !c.is_empty()) else {
        return;
    };
    let parent: Option<String> = sqlx::query_scalar(
        "SELECT s.id FROM sessions s
          WHERE s.installation_id = ?1 AND s.id <> ?2 AND s.archived = 0 AND s.cwd = ?3
            AND EXISTS (
              SELECT 1 FROM session_events o
               WHERE o.session_id = s.id
                 AND json_extract(o.payload, '$.entry_id') IN (
                   SELECT json_extract(payload, '$.entry_id') FROM session_events
                    WHERE session_id = ?2 AND json_extract(payload, '$.entry_id') IS NOT NULL
                 ))
          ORDER BY s.updated_at DESC LIMIT 1",
    )
    .bind(installation_id)
    .bind(session_id)
    .bind(&cwd)
    .fetch_optional(&st.pool)
    .await
    .unwrap_or_default();
    let found = parent;
    let parent = match found {
        Some(p) => Some(p),
        None => {
            // The parent may predate chains (legacy rows carry no entry ids).
            // Fallback: same cwd, same FIRST user prompt — a resume copies the
            // head of the conversation verbatim. Rare false positives (two
            // unrelated sessions opened with the identical first prompt)
            // archive the older one, which is visible and undoable.
            let first_text: Option<String> = sqlx::query_scalar(
                "SELECT json_extract(payload, '$.text') FROM session_events
                  WHERE session_id = ?1 AND kind = 'message.end'
                    AND json_extract(payload, '$.role') = 'user'
                  ORDER BY sequence LIMIT 1",
            )
            .bind(session_id)
            .fetch_optional(&st.pool)
            .await
            .unwrap_or_default();
            match first_text.filter(|t| t.trim().len() >= 8) {
                Some(t) => {
                    sqlx::query_scalar(
                        "SELECT s.id FROM sessions s
                          WHERE s.installation_id = ?1 AND s.id <> ?2 AND s.archived = 0 AND s.cwd = ?3
                            AND EXISTS (
                              SELECT 1 FROM session_events o
                               WHERE o.session_id = s.id AND o.kind = 'message.end'
                                 AND json_extract(o.payload, '$.role') = 'user'
                                 AND json_extract(o.payload, '$.text') = ?4)
                          ORDER BY s.updated_at DESC LIMIT 1",
                    )
                    .bind(installation_id)
                    .bind(session_id)
                    .bind(&cwd)
                    .bind(t.trim())
                    .fetch_optional(&st.pool)
                    .await
                    .unwrap_or_default()
                }
                None => None,
            }
        }
    };
    let Some(pid) = parent else { return };
    let _ = sqlx::query("UPDATE sessions SET archived = 1, updated_at = ?2 WHERE id = ?1")
        .bind(&pid)
        .bind(crate::db::now_ts())
        .execute(&st.pool)
        .await;
    let _ = sqlx::query("UPDATE sessions SET continued_from = ?2 WHERE id = ?1")
        .bind(session_id)
        .bind(&pid)
        .execute(&st.pool)
        .await;
    tracing::info!(session_id, continued_from = %pid, "resumed session adopted its predecessor");
    crate::http::broadcast_session(st, &pid).await;
}

/// Chain entries carry final content; the live payload vocabulary is kept so
/// the web reducer needs no new kinds. `entry_id` rides in the stored and
/// fanned-out payload so the browser can key durable rows.
fn normalize_payload(kind: &str, entry_id: &str, payload: &Value) -> Value {
    let mut out = match payload.as_object() {
        Some(o) => o.clone(),
        None => serde_json::Map::new(),
    };
    out.insert("kind".into(), json!(kind));
    out.insert("entry_id".into(), json!(entry_id));
    out.insert("chain".into(), json!(true));
    match kind {
        "tool.end" => {
            out.entry("is_error").or_insert(json!(false));
            out.entry("output").or_insert(json!(""));
        }
        _ => {
            out.entry("text").or_insert(json!(""));
        }
    }
    Value::Object(out)
}

/// `chain.have` negotiation: the deepest id the server holds for this
/// session, taken in the client's tip-first walk order.
pub async fn deepest_known(
    pool: &SqlitePool,
    session_id: &str,
    ids: &[String],
) -> Result<Option<String>, sqlx::Error> {
    if ids.is_empty() {
        return Ok(None);
    }
    // IN(...) with a dynamic list: build placeholders.
    let placeholders = vec!["?"; ids.len()].join(",");
    let sql = format!(
        "SELECT entry_id FROM session_events
          WHERE session_id = ?1 AND entry_id IS NOT NULL AND superseded = 0
            AND entry_id IN ({placeholders})"
    );
    let mut q = sqlx::query_as::<_, (String,)>(&sql).bind(session_id);
    for id in ids {
        q = q.bind(id.clone());
    }
    let found: Vec<String> = q.fetch_all(pool).await?.into_iter().map(|r| r.0).collect();
    let set: std::collections::HashSet<String> = found.into_iter().collect();
    for id in ids {
        // ids arrive tip-first: the first hit is the deepest shared commit.
        if set.contains(id) {
            return Ok(Some(id.clone()));
        }
    }
    Ok(None)
}

/// Explicit reset (resync endpoint): hide everything, null the ref, and let
/// the client re-push the whole branch. Rows are never deleted; GC may reap
/// superseded rows later (docs/sync-diff-design.md, Garbage collection).
pub async fn reset_chain(st: &AppState, session_id: &str) -> Result<(), sqlx::Error> {
    sqlx::query(
        "UPDATE session_events SET superseded = 1
          WHERE session_id = ?1 AND superseded = 0
            AND kind IN ('message.end','tool.end','session.compact','tool.start')",
    )
    .bind(session_id)
    .execute(&st.pool)
    .await?;
    sqlx::query("UPDATE sessions SET tip_entry_id = NULL, entry_count = 0 WHERE id = ?1")
        .bind(session_id)
        .execute(&st.pool)
        .await?;
    Ok(())
}

#[cfg(test)]
mod chain_tests {
    use super::*;
    use crate::model::{EventIn, SessionMetaIn};
    use crate::events::{ensure_runtime, ingest_event_chain};
    use serde_json::json;

    /// Per-test ids: the session cache in AppState is process-global by
    /// (installation, native_id), so tests must not share keys.
    struct T {
        st: AppState,
        install: String,
        native: String,
        runtime: String,
        sid: String,
    }

    async fn setup(tag: &str) -> T {
        let dir = std::env::temp_dir().join(format!("pihub-chain-{tag}-{}", crate::db::new_id("")));
        std::fs::create_dir_all(&dir).unwrap();
        let db = dir.join("test.db");
        let cfg = crate::config::Config {
            database_url: format!("sqlite://{}?mode=rwc", db.display()),
            max_conn: 1,
            ..Default::default()
        };
        let st = AppState::build(cfg).await.unwrap();
        sqlx::query(
            "INSERT INTO users (id, username, email, password_hash, role)
             VALUES (1, 'u', 'u@example.com', 'x', 'admin')",
        )
        .execute(&st.pool)
        .await
        .unwrap();
        let install = format!("inst_{tag}");
        let runtime = format!("rt_{tag}");
        let native = format!("native-{tag}");
        sqlx::query("INSERT INTO installations (id, user_id) VALUES (?1, 1)")
            .bind(&install)
            .execute(&st.pool)
            .await
            .unwrap();
        ensure_runtime(&st.pool, &runtime, &install, 1, &[], None, None).await.unwrap();
        let sid = crate::events::upsert_session(
            &st.pool,
            &install,
            1,
            &runtime,
            &SessionMetaIn {
                native_id: Some(native.clone()),
                path: None,
                name: None,
                cwd: Some("/tmp".into()),
                model: None,
                thinking_level: None,
                context_used: None,
                context_max: None,
            },
            true,
        )
        .await
        .unwrap();
        T { st, install, native, runtime, sid }
    }

    fn entry(id: &str, parent: Option<&str>, text: &str) -> ChainEntryIn {
        ChainEntryIn {
            entry_id: id.into(),
            parent_id: parent.map(String::from),
            kind: "message.end".into(),
            payload: json!({ "role": "user", "text": text, "message_id": format!("live_{id}") }),
        }
    }

    impl T {
        fn push(&self, base: Option<&str>, entries: Vec<ChainEntryIn>) -> ChainPushIn {
            ChainPushIn {
                runtime_id: self.runtime.clone(),
                native_id: self.native.clone(),
                base: base.map(String::from),
                entries,
            }
        }
        async fn apply(&self, p: &ChainPushIn) -> ApplyOutcome {
            apply_push(&self.st, &self.install, &self.sid, p).await.unwrap()
        }
        async fn tip(&self) -> (Option<String>, i64, i64) {
            sqlx::query_as::<_, (Option<String>, i64, i64)>(
                "SELECT s.tip_entry_id, s.entry_count, s.chain_mode FROM sessions s WHERE s.id = ?1",
            )
            .bind(&self.sid)
            .fetch_one(&self.st.pool)
            .await
            .unwrap()
        }
        async fn visible(&self) -> Vec<(String, String)> {
            sqlx::query_as::<_, (String, String)>(
                "SELECT kind, payload FROM session_events
                  WHERE session_id = ?1 AND superseded = 0 ORDER BY id",
            )
            .bind(&self.sid)
            .fetch_all(&self.st.pool)
            .await
            .unwrap()
        }
        async fn ingest(&self, seq: i64, event: serde_json::Value) {
            let frame = EventIn {
                v: Some(1),
                runtime_id: self.runtime.clone(),
                seq,
                session: None,
                event,
            };
            ingest_event_chain(&self.st, &self.install, 1, &self.runtime, &frame)
                .await
                .unwrap();
        }
    }

    #[tokio::test]
    async fn full_push_initializes_ref_and_is_idempotent() {
        let t = setup("full").await;
        let p = t.push(None, vec![entry("a", None, "one"), entry("b", Some("a"), "two")]);
        let r1 = t.apply(&p).await;
        println!("R1={:?} TIP={:?}", r1, t.tip().await);
        assert!(matches!(r1, ApplyOutcome::Applied { .. }));
        assert_eq!(t.tip().await, (Some("b".into()), 2, 1));

        // Lost-ack resend of the same chunk: no-op that still reports Applied.
        assert!(matches!(t.apply(&p).await, ApplyOutcome::Applied { .. }));
        assert_eq!(t.tip().await, (Some("b".into()), 2, 1));
        assert_eq!(t.visible().await.len(), 2);
    }

    #[tokio::test]
    async fn same_runtime_reinit_repush_keeps_history_visible() {
        // /reload rebuilds the client chain index and re-inits from root with
        // ids the server already stores: the wipe sweep must not strand rows
        // the re-push "already has" (prod incident: whole transcript hidden,
        // web left with only post-reset live rows).
        let t = setup("reinit-repush").await;
        let p = t.push(None, vec![entry("a", None, "one"), entry("b", Some("a"), "two")]);
        t.apply(&p).await;
        t.apply(&p).await; // re-init re-push: inserted 0, wipe ran first
        assert_eq!(t.visible().await.len(), 2, "chain claims its own entries");
        let hidden: i64 = sqlx::query_scalar(
            "SELECT COUNT(*) FROM session_events WHERE entry_id IS NOT NULL AND superseded = 1",
        )
        .fetch_one(&t.st.pool)
        .await
        .unwrap();
        assert_eq!(hidden, 0);
    }

    #[tokio::test]
    async fn fast_forward_only() {
        let t = setup("ff").await;
        t.apply(&t.push(None, vec![entry("a", None, "one")])).await;
        let dump1: Vec<String> = sqlx::query_scalar(
            "SELECT COALESCE(entry_id,'-') || '|sup=' || superseded || '|seq=' || sequence FROM session_events ORDER BY id",
        ).fetch_all(&t.st.pool).await.unwrap();
        println!("FF after p1 TIP={:?} ROWS={:?}", t.tip().await, dump1);
        // Wrong base -> reject with the real tip (client renegotiates).
        match t.apply(&t.push(Some("zz"), vec![entry("b", Some("zz"), "two")])).await {
            ApplyOutcome::NotFastForward { server_tip } => {
                assert_eq!(server_tip.as_deref(), Some("a"))
            }
            _ => panic!("expected not_fast_forward"),
        }
        // A zombie runtime trying to re-init against a live ref is refused.
        assert!(matches!(
            t.apply(&t.push(None, vec![entry("z", None, "zombie")])).await,
            ApplyOutcome::NotFastForward { .. }
        ));
        // Correct continuation applies.
        let r = t.apply(&t.push(Some("a"), vec![entry("b", Some("a"), "two")])).await;
        let dump2: Vec<String> = sqlx::query_scalar(
            "SELECT COALESCE(entry_id,'-') || '|sup=' || superseded || '|seq=' || sequence FROM session_events ORDER BY id",
        ).fetch_all(&t.st.pool).await.unwrap();
        println!("FF p2 R={:?} TIP={:?} ROWS={:?}", r, t.tip().await, dump2);
        assert!(matches!(r, ApplyOutcome::Applied { .. }));
        assert_eq!(t.tip().await, (Some("b".into()), 2, 1));
    }

    #[tokio::test]
    async fn have_walk_finds_deepest_shared() {
        let t = setup("have").await;
        t.apply(&t.push(None, vec![entry("a", None, "1"), entry("b", Some("a"), "2")]))
            .await;
        // Client walked tip-first over a longer branch [x,y,b,a,...].
        let found = deepest_known(
            &t.st.pool,
            &t.sid,
            &["x".into(), "y".into(), "b".into(), "a".into()],
        )
        .await
        .unwrap();
        assert_eq!(found.as_deref(), Some("b"));
        let none = deepest_known(&t.st.pool, &t.sid, &["q".into(), "r".into()])
            .await
            .unwrap();
        assert_eq!(none, None);
    }

    #[tokio::test]
    async fn chain_supersedes_live_rows_and_reports_replaces() {
        let t = setup("sup").await;
        // Live streaming row first (scratch), then the chain row lands.
        t.ingest(
            1,
            json!({ "kind": "message.end", "message_id": "m1", "role": "user", "text": "hi" }),
        )
        .await;
        let all: Vec<String> = sqlx::query_scalar(
            "SELECT id || '|' || session_id || '|' || kind || '|' || COALESCE(entry_id,'-') || '|' || superseded FROM session_events",
        ).fetch_all(&t.st.pool).await.unwrap();
        let vis0 = t.visible().await;
        println!("SID={} ALL={:?} VIS={:?}", t.sid, all, vis0);
        assert_eq!(vis0.len(), 1);

        match t
            .apply(&t.push(
                None,
                vec![ChainEntryIn {
                    entry_id: "a".into(),
                    parent_id: None,
                    kind: "message.end".into(),
                    payload: json!({ "role": "user", "text": "hi" }),
                }],
            ))
            .await
        {
            ApplyOutcome::Applied { replaced, .. } => {
                assert!(replaced.contains(&"m1".to_string()), "live id reported: {replaced:?}")
            }
            _ => panic!("expected applied"),
        }
        let vis = t.visible().await;
        assert_eq!(vis.len(), 1);
        assert!(vis[0].1.contains("\"chain\":true"));
    }

    #[tokio::test]
    async fn settle_supersedes_live_tool_start_and_lists_ids() {
        let t = setup("tstart").await;
        // live turn: tool.start then tool.end (scratch rows)
        t.ingest(
            1,
            json!({ "kind": "tool.start", "tool_call_id": "tc1", "name": "bash", "args": "{}" }),
        )
        .await;
        t.ingest(
            2,
            json!({ "kind": "tool.end", "tool_call_id": "tc1", "name": "bash", "output": "ok" }),
        )
        .await;
        let vis = t.visible().await;
        assert_eq!(vis.len(), 2, "both live rows visible while the tool runs");

        match t
            .apply(&t.push(
                None,
                vec![ChainEntryIn {
                    entry_id: "a".into(),
                    parent_id: None,
                    kind: "tool.end".into(),
                    payload: json!({ "tool_call_id": "tc1", "name": "bash", "args": "{}", "output": "ok" }),
                }],
            ))
            .await
        {
            ApplyOutcome::Applied { replaced, .. } => {
                assert!(replaced.contains(&"tc1".to_string()), "tool id reported: {replaced:?}")
            }
            other => panic!("expected applied, got {other:?}"),
        }
        let vis = t.visible().await;
        // exactly one tool row survives: the durable chain row. The live
        // tool.start MUST be claimed too - a window full of orphan starts
        // renders "running" stubs and pins tools to the turn head.
assert_eq!(vis.len(), 1, "chain row alone remains: {vis:?}");
        assert!(vis[0].1.contains("\"chain\":true"));
    }

    #[tokio::test]
    async fn presence_stamp_is_last_write_wins() {
        let t = setup("stamp").await;
        let mk = |busy: bool, stamp: i64| json!({ "kind": "agent.state", "busy": busy, "stamp": stamp });
        t.ingest(1, mk(true, 200)).await;
        let got: (Option<i64>, Option<i64>) = sqlx::query_as(
            "SELECT busy, busy_stamp FROM sessions WHERE id = ?1",
        )
        .bind(&t.sid)
        .fetch_one(&t.st.pool)
        .await
        .unwrap();
        assert_eq!(got, (Some(1), Some(200)));
        // A stale presence (lower stamp) delivered late must not clobber.
        t.ingest(2, mk(false, 100)).await;
        let got: (Option<i64>, Option<i64>) = sqlx::query_as(
            "SELECT busy, busy_stamp FROM sessions WHERE id = ?1",
        )
        .bind(&t.sid)
        .fetch_one(&t.st.pool)
        .await
        .unwrap();
        assert_eq!(got, (Some(1), Some(200)));
    }

    #[tokio::test]
    async fn resumed_session_adopts_predecessor_sharing_entry_ids() {
        let t = setup("resume").await;
        // a parent session ran first in the same cwd, leaving entry r1 behind
        let pid = crate::events::upsert_session(
            &t.st.pool,
            &t.install,
            1,
            &t.runtime,
            &SessionMetaIn {
                native_id: Some("native-resume-parent".into()),
                path: None,
                name: None,
                cwd: Some("/tmp".into()),
                model: None,
                thinking_level: None,
                context_used: None,
                context_max: None,
            },
            true,
        )
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO session_events (session_id, runtime_id, sequence, kind, class, payload, created_at)
             VALUES (?1, ?2, 1, 'message.end', 'canonical', '{\"entry_id\":\"r1\",\"chain\":true,\"role\":\"user\",\"text\":\"start\"}', '2026-01-01T00:00:00Z')",
        )
        .bind(&pid)
        .bind(&t.runtime)
        .execute(&t.st.pool)
        .await
        .unwrap();
        // the resumed child re-syncs from zero with the SAME entry ids
        let p = t.push(None, vec![entry("r1", None, "start"), entry("r2", Some("r1"), "next")]);
        match apply_push(&t.st, &t.install, &t.sid, &p).await.unwrap() {
            ApplyOutcome::Applied { count, .. } => assert!(count >= 2),
            other => panic!("{other:?}"),
        }
        let archived: i64 = sqlx::query_scalar("SELECT archived FROM sessions WHERE id = ?1")
            .bind(&pid)
            .fetch_one(&t.st.pool)
            .await
            .unwrap();
        assert_eq!(archived, 1);
        let continued: Option<String> =
            sqlx::query_scalar("SELECT continued_from FROM sessions WHERE id = ?1")
                .bind(&t.sid)
                .fetch_one(&t.st.pool)
                .await
                .unwrap();
        assert_eq!(continued.as_deref(), Some(pid.as_str()));
    }

    #[tokio::test]
    async fn resumed_session_adopts_predecessor_by_first_prompt_text() {
        let t = setup("resume2").await;
        // parent with LEGACY rows: no entry_id anywhere, identical first prompt
        let pid = crate::events::upsert_session(
            &t.st.pool,
            &t.install,
            1,
            &t.runtime,
            &SessionMetaIn {
                native_id: Some("native-resume2-parent".into()),
                path: None,
                name: None,
                cwd: Some("/tmp".into()),
                model: None,
                thinking_level: None,
                context_used: None,
                context_max: None,
            },
            true,
        )
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO session_events (session_id, runtime_id, sequence, kind, class, payload, created_at)
             VALUES (?1, ?2, 1, 'message.end', 'canonical', '{\"role\":\"user\",\"text\":\"start of the road\"}', '2026-01-01T00:00:00Z')",
        )
        .bind(&pid)
        .bind(&t.runtime)
        .execute(&t.st.pool)
        .await
        .unwrap();
        let p = t.push(None, vec![entry("x1", None, "start of the road"), entry("x2", Some("x1"), "onward")]);
        match apply_push(&t.st, &t.install, &t.sid, &p).await.unwrap() {
            ApplyOutcome::Applied { count, .. } => assert!(count >= 2),
            other => panic!("{other:?}"),
        }
        let archived: i64 = sqlx::query_scalar("SELECT archived FROM sessions WHERE id = ?1")
            .bind(&pid)
            .fetch_one(&t.st.pool)
            .await
            .unwrap();
        assert_eq!(archived, 1);
    }
}
