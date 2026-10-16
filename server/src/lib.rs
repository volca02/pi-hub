pub mod agents;
pub mod audit;
pub mod auth;
pub mod config;
pub mod cursor;
pub mod db;
pub mod dispatch;
pub mod error;
pub mod events;
pub mod fanout;
pub mod http;
pub mod model;
pub mod state;
pub mod static_files;
pub mod ws_agent;
pub mod ws_browser;

pub use config::Config;
pub use error::{ApiError, AppError};
pub use state::AppState;

/// Build an application router from a fully-prepared state.
pub fn router(state: AppState) -> axum::Router {
    http::router(state)
}

/// Convenience: load config from environment (plus overrides), build state, router.
pub async fn from_env() -> Result<(axum::Router, AppState), AppError> {
    let cfg = Config::from_env()?;
    let state = AppState::connect(cfg).await?;
    Ok((router(state.clone()), state))
}
