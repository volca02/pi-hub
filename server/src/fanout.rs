use std::sync::Arc;

use tokio::sync::broadcast;

use crate::model::FanMsg;

/// Tokio broadcast fan-out towards browser sockets.
#[derive(Clone)]
pub struct Fanout {
    tx: broadcast::Sender<Arc<FanMsg>>,
}

impl Fanout {
    pub fn new(tx: broadcast::Sender<Arc<FanMsg>>) -> Self {
        Self { tx }
    }

    pub fn subscribe(&self) -> broadcast::Receiver<Arc<FanMsg>> {
        self.tx.subscribe()
    }

    pub fn publish(&self, msg: FanMsg) {
        let _ = self.tx.send(Arc::new(msg));
    }
}
