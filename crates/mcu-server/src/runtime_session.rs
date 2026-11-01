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
                RequestControl::for_session(owner),
            )
        })
        .await
        .map_err(|error| error.to_string())?
        .map_err(|error| error.to_string())?;
        if !matches!(connected, EngineResponse::SessionConnected) {
            return Err("engine returned mismatched session registration".into());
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
            },
            runtime: tokio::runtime::Handle::current(),
            observations: Mutex::new(std::collections::VecDeque::new()),
            images: Mutex::new(Vec::new()),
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
            lifetime,
            session_id,
        })
    }
}

pub(super) async fn cleanup(server: MigrationServer) -> Result<(), String> {
    server.lifetime.cancel();
    server.javascript.reset();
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
    .map_err(|error| error.to_string())?
    .map_err(|error| error.to_string())?;
    if !matches!(result, EngineResponse::SessionDisconnected) {
        return Err("engine returned mismatched session disconnect".into());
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
