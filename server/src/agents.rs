use std::collections::{HashMap, HashSet};
use std::sync::Mutex;

use serde_json::Value;
use tokio::sync::mpsc::UnboundedSender;

/// Key identifying the live generation slot of a runtime.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct RtKey {
    pub installation_id: String,
    pub runtime_id: String,
}

#[derive(Debug, Clone)]
pub struct Handle {
    pub epoch: i64,
    pub sender: UnboundedSender<Value>,
    pub capabilities: Vec<String>,
    pub user_id: i64,
}

/// Live agent connections + in-flight command bookkeeping.
#[derive(Debug, Default)]
pub struct Registry {
    conns: Mutex<HashMap<RtKey, Handle>>,
    /// runtime_id -> session native_id currently active there (from hello).
    active: Mutex<HashMap<RtKey, String>>,
    /// command_id -> runtime that ever reported a status for it.
    pub status_seen: Mutex<HashSet<String>>,
    pub in_flight: Mutex<HashMap<String, String>>,
}

impl Registry {
    /// Register a connection, returning the handle it replaced (if any).
    pub fn attach(&self, key: RtKey, h: Handle) -> Option<Handle> {
        let mut g = self.conns.lock().unwrap_or_else(|p| p.into_inner());
        g.insert(key, h)
    }

    /// Remove a connection only if it is still the given epoch (no ABA).
    pub fn detach(&self, key: &RtKey, epoch: i64) -> bool {
        let mut g = self.conns.lock().unwrap_or_else(|p| p.into_inner());
        match g.get(key) {
            Some(h) if h.epoch == epoch => {
                g.remove(key);
                true
            }
            _ => false,
        }
    }

    pub fn get(&self, key: &RtKey) -> Option<Handle> {
        let g = self.conns.lock().unwrap_or_else(|p| p.into_inner());
        g.get(key).cloned()
    }

    pub fn set_active(&self, key: RtKey, native_id: Option<String>) {
        let mut g = self.active.lock().unwrap_or_else(|p| p.into_inner());
        match native_id {
            Some(n) => {
                g.insert(key, n);
            }
            None => {
                g.remove(&key);
            }
        }
    }

    pub fn active_native(&self, key: &RtKey) -> Option<String> {
        let g = self.active.lock().unwrap_or_else(|p| p.into_inner());
        g.get(key).cloned()
    }

    pub fn clear_active_for_runtime(&self, runtime_id: &str) {
        let mut g = self.active.lock().unwrap_or_else(|p| p.into_inner());
        g.retain(|k, _| k.runtime_id != runtime_id);
    }

    /// Close every live connection for an installation (token revocation).
    pub fn close_installation(&self, installation_id: &str) -> usize {
        let mut g = self.conns.lock().unwrap_or_else(|p| p.into_inner());
        let mut n = 0;
        g.retain(|k, h| {
            if k.installation_id == installation_id {
                let _ = h
                    .sender
                    .send(serde_json::json!({ "v": 1, "type": "close", "code": 4403 }));
                n += 1;
                false
            } else {
                true
            }
        });
        n
    }

    pub fn close_runtime(&self, key: &RtKey, code: u16) -> bool {
        let g = self.conns.lock().unwrap_or_else(|p| p.into_inner());
        if let Some(h) = g.get(key) {
            let _ = h
                .sender
                .send(serde_json::json!({ "v": 1, "type": "close", "code": code }));
            return true;
        }
        false
    }

    pub fn has_runtime(&self, installation_id: &str, runtime_id: &str) -> bool {
        self.conns
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .contains_key(&RtKey {
                installation_id: installation_id.to_string(),
                runtime_id: runtime_id.to_string(),
            })
    }

    pub fn connected_runtime_ids(&self, installation_id: &str) -> Vec<String> {
        self.conns
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .iter()
            .filter(|(k, _)| k.installation_id == installation_id)
            .map(|(k, _)| k.runtime_id.clone())
            .collect()
    }
}
