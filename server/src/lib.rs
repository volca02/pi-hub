pub mod agents;
pub mod audit;
pub mod auth;
pub mod chain;
pub mod config;
pub mod cursor;
pub mod db;
pub mod dispatch;
pub mod error;
pub mod events;
pub mod gauge;
pub mod peers;
pub mod fanout;
pub mod http;
pub mod model;
pub mod state;
pub mod ws_agent;
pub mod ws_browser;

pub use config::Config;
pub use error::{ApiError, AppError};
pub use state::AppState;
pub use model::{FanMsg, InstallationOut, SessionSummaryOut, UserOut};

/// Build an application router from a fully-prepared state.
pub fn router(state: AppState) -> axum::Router {
    http::router(state)
}

/// Convenience: read `PI_HUB_*` env, open the DB, build state.
pub async fn from_env() -> Result<AppState, AppError> {
    let cfg = Config::from_env()?;
    AppState::connect(cfg).await
}

/// Bind `addr` and serve `router` with a graceful ctrl-c/terminate shutdown.
pub async fn serve(
    router: axum::Router,
    addr: std::net::SocketAddr,
) -> Result<(), Box<dyn std::error::Error>> {
    let listener = tokio::net::TcpListener::bind(addr).await?;
    axum::serve(listener, router)
        .with_graceful_shutdown(shutdown_signal())
        .await?;
    Ok(())
}

async fn shutdown_signal() {
    let ctrl_c = async {
        tokio::signal::ctrl_c().await.ok();
    };
    #[cfg(unix)]
    let terminate = async {
        if let Ok(mut sig) =
            tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())
        {
            sig.recv().await;
        }
    };
    #[cfg(not(unix))]
    let terminate = std::future::pending::<()>();
    tokio::select! {
        _ = ctrl_c => {}
        _ = terminate => {}
    }
}
