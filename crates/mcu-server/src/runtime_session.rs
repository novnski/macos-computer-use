use super::{
    MigrationServer, engine_call::EngineCaller, js_native::NativeJsBridge,
    production_catalog::Catalog, production_shape::ResultShape,
};
use mcu_engine::{
    EngineRequest, EngineResponse, EngineService, EngineSocketClient, RequestControl,
};
use mcu_js::JsSession;
use mcu_protocol::TraceContext;
use mcu_telemetry::Telemetry;
use std::{
    path::PathBuf,
    sync::{Arc, Mutex},
    time::Duration,
};
use tokio_util::sync::CancellationToken;

#[derive(Clone)]
pub(super) struct SessionFactory {
    pub telemetry: Telemetry,
    pub engine: Arc<dyn EngineService>,
    pub remote_engine: Option<EngineSocketClient>,
    pub socket: Option<PathBuf>,
    pub migration_probe: bool,
    pub catalog: Arc<Catalog>,
}

impl SessionFactory {
    pub async fn create(&self, session_id: String) -> Result<MigrationServer, String> {
        let result_shape = Arc::new(ResultShape::from_env()?);
        let engine = self.engine.clone();
        let owner = session_id.clone();
        let connected = tokio::task::spawn_blocking(move || {
            engine.handle_controlled(
                EngineRequest::SessionConnected,
                TraceContext::root(),
                RequestControl::with_timeout_for_session(Duration::from_secs(10), owner),
            )
        })
        .await;
        let registration_error = match connected {
            Ok(Ok(EngineResponse::SessionConnected)) => None,
            Ok(Ok(_)) => Some("engine returned mismatched session registration".to_owned()),
            Ok(Err(error)) => Some(error.to_string()),
            Err(error) => Some(error.to_string()),
        };
        if let Some(error) = registration_error {
            if self
                .remote_engine
                .as_ref()
                .is_some_and(EngineSocketClient::owner_lost)
            {
                return Err(error);
            }
            let engine = self.engine.clone();
            let owner = session_id.clone();
            // Registration can commit before its acknowledgement is lost. No binding resources
            // exist yet; an owner-authenticated close safely rolls back only this provisional lease.
            let rollback = tokio::task::spawn_blocking(move || {
                engine.handle_controlled(
                    EngineRequest::SessionDisconnected,
                    TraceContext::root(),
                    RequestControl::with_timeout_for_session(Duration::from_secs(5), owner),
                )
            })
            .await;
            return Err(match rollback {
                Ok(Ok(EngineResponse::SessionDisconnected)) => error,
                Ok(Ok(_)) => {
                    format!("{error}; registration rollback returned mismatched acknowledgement")
                }
                Ok(Err(cleanup)) => format!("{error}; registration rollback incomplete: {cleanup}"),
                Err(cleanup) => format!("{error}; registration rollback join failed: {cleanup}"),
            });
        }
        let lifetime = CancellationToken::new();
        let client_label = Arc::new(Mutex::new(None));
        let native_bridge = Arc::new(NativeJsBridge {
            caller: EngineCaller {
                engine: self.engine.clone(),
                remote_engine: self.remote_engine.clone(),
                lifetime: lifetime.clone(),
                session_id: session_id.clone(),
                telemetry: self.telemetry.clone(),
                client_label: client_label.clone(),
                fence: Default::default(),
            },
            runtime: tokio::runtime::Handle::current(),
            observations: Mutex::new(Default::default()),
            cells: Default::default(),
            images: Mutex::new(Default::default()),
            production_compatibility: !self.migration_probe,
            browser: mcu_browser::BrowserSession::new(session_id.clone(), self.socket.as_deref()),
        });
        Ok(MigrationServer {
            telemetry: self.telemetry.clone(),
            engine: self.engine.clone(),
            remote_engine: self.remote_engine.clone(),
            javascript: JsSession::new(native_bridge.clone(), lifetime.clone()),
            native_bridge,
            migration_probe: self.migration_probe,
            catalog: self.catalog.clone(),
            result_shape,
            client_label,
            progress_registry: Arc::new(super::mcp_progress_transport::ProgressRegistry::default()),
            mcp_abort: CancellationToken::new(),
            mcp_progress_supported: Arc::new(std::sync::atomic::AtomicBool::new(false)),
            lifetime,
            session_id,
        })
    }
}

pub(super) async fn cleanup(server: MigrationServer) -> Result<(), String> {
    server.lifetime.cancel();
    server.javascript.reset();
    server.javascript_settled().await.map_err(|error| {
        format!(
            "JavaScript publication drain did not settle: {}",
            error.message
        )
    })?;
    server
        .javascript
        .wait_for_idle(Duration::from_secs(10))
        .await
        .map_err(|error| format!("JavaScript cleanup did not settle: {}", error.message))?;
    server
        .native_bridge
        .browser
        .shutdown()
        .await
        .map_err(|error| format!("browser cleanup did not settle: {error}"))?;
    let owner_lost = || {
        server
            .remote_engine
            .as_ref()
            .is_some_and(EngineSocketClient::owner_lost)
    };
    let log_lost_owner = || {
        server
            .telemetry
            .event(mcu_telemetry::Level::Info, "session_engine_lost", None)
            .emit();
    };
    if owner_lost() {
        log_lost_owner();
        return Ok(());
    }
    let engine = server.engine.clone();
    let owner = server.session_id.clone();
    // A fresh cleanup control is deliberately independent from the cancelled request lifetime.
    let result = tokio::task::spawn_blocking(move || {
        engine.handle_controlled(
            EngineRequest::SessionDisconnected,
            TraceContext::root(),
            RequestControl::for_session(owner),
        )
    })
    .await
    .map_err(|error| error.to_string())?;
    let result = match result {
        Ok(response) => response,
        // The owner can exit between the check and the guarded disconnect.
        Err(_) if owner_lost() => {
            log_lost_owner();
            return Ok(());
        }
        // The app-owned engine stopped (its socket is gone or refuses connections), so every
        // session it owned ended with it and nothing is left to release.
        Err(mcu_engine::EngineError::Transport(_))
            if server
                .remote_engine
                .as_ref()
                .is_some_and(mcu_engine::EngineSocketClient::engine_gone) =>
        {
            server
                .telemetry
                .event(mcu_telemetry::Level::Info, "session_engine_gone", None)
                .emit();
            return Ok(());
        }
        Err(error) => return Err(error.to_string()),
    };
    if !matches!(result, EngineResponse::SessionDisconnected) {
        return Err("engine returned mismatched session disconnect".into());
    }
    // An embedded engine exits with this process: let the session's recording thread discard
    // its partial output first. An app-owned engine returns at once and finishes on its own.
    // A timeout is not a failed disconnect: the next engine launch removes abandoned partials.
    let engine = server.engine.clone();
    let owner = server.session_id.clone();
    let settled = tokio::task::spawn_blocking(move || {
        engine.settle_session_cleanup(&owner, Duration::from_secs(12))
    })
    .await
    .map_err(|error| error.to_string())?;
    if !settled {
        server
            .telemetry
            .event(
                mcu_telemetry::Level::Warn,
                "session_cleanup_unsettled",
                None,
            )
            .emit();
    }
    Ok(())
}

pub(super) async fn stop_signal() {
    #[cfg(unix)]
    {
        if let Ok(mut signal) =
            tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())
        {
            tokio::select! {_=signal.recv()=>{},_=tokio::signal::ctrl_c()=>{}}
            return;
        }
    }
    let _ = tokio::signal::ctrl_c().await;
}
