#[tokio::main]
async fn main() -> ExitCode {
    let arguments:Vec<_>=std::env::args_os().skip(1).collect();
    if arguments.len()==1 && arguments[0]==std::ffi::OsStr::new("--pasteboard-lease-child") {return ExitCode::from(u8::try_from(mcu_engine::clipboard_lease_child()).unwrap_or(70));}
    if arguments.len()==1 && arguments[0]==std::ffi::OsStr::new("--clipboard-child") {return ExitCode::from(u8::try_from(mcu_engine::clipboard_child()).unwrap_or(70));}
    if arguments.len()==1 && arguments[0]==std::ffi::OsStr::new("--substitution-guard") {return ExitCode::from(u8::try_from(mcu_engine::substitutions::run_guard_stdio()).unwrap_or(70));}
    if arguments.iter().any(|arg|arg==std::ffi::OsStr::new("--catalog")){
        let client=arguments.iter().position(|arg|arg==std::ffi::OsStr::new("--client")).and_then(|index|arguments.get(index+1)).and_then(|name|name.to_str()).unwrap_or("tool-budget");
        return match production_catalog::Catalog::from_env().and_then(|catalog|production_shape::ResultShape::from_env().map(|shape|catalog.list(shape.single_form(client)))){
            Ok(tools)=>{println!("{}",serde_json::json!({"tools":tools}));ExitCode::SUCCESS},
            Err(error)=>{eprintln!("mcu-server catalog configuration: {error}");ExitCode::from(78)},
        };
    }
    let daemon=arguments.iter().position(|arg|arg==std::ffi::OsStr::new("--daemon")).and_then(|index|arguments.get(index+1)).map(PathBuf::from);
    if arguments.iter().any(|arg|arg==std::ffi::OsStr::new("--daemon"))&&daemon.is_none(){eprintln!("--daemon requires a private absolute socket path");return ExitCode::from(78);}
    let worker_stdio=arguments.iter().any(|arg|arg==std::ffi::OsStr::new("--worker-stdio")||arg==std::ffi::OsStr::new("--stdio"));
    let worker=worker_stdio||daemon.is_some();
    if worker{if let Err(error)=worker_daemon::validate_flags(&arguments){eprintln!("{error}");return ExitCode::from(78);}}
    else if !arguments.is_empty(){eprintln!("unknown mcu-server argument");return ExitCode::from(78);}
    if worker_stdio&&daemon.is_some(){eprintln!("worker stdio and daemon modes are mutually exclusive");return ExitCode::from(78);}
    if worker&&let Err(error)=worker_identity::identity(){eprintln!("worker identity unavailable: {error}");return ExitCode::from(78);}
    let migration_probe=std::env::var("MACOS_COMPUTER_USE_MIGRATION_PROBE").as_deref()==Ok("1");
    let connected=std::env::var("MACOS_COMPUTER_USE_RUST_CONNECTED_SERVER").as_deref()==Ok("1")||worker;
    let mode=match(migration_probe,connected){
        (true,false)=>"migration_probe",(false,true)=>if worker{"worker_connected"}else{"connected"},
        (false,false)=>{eprintln!("mcu-server requires explicit connected mode and an app-owned engine socket; embedded engine is available only with MACOS_COMPUTER_USE_MIGRATION_PROBE=1");return ExitCode::from(78);},
        (true,true)=>{eprintln!("connected and migration probe modes are mutually exclusive");return ExitCode::from(78);},
    };
    let socket=std::env::var_os("MACOS_COMPUTER_USE_ENGINE_SOCKET").map(PathBuf::from).or_else(||worker.then(mcu_engine::default_engine_socket));
    if connected&&socket.is_none(){eprintln!("connected mcu-server requires MACOS_COMPUTER_USE_ENGINE_SOCKET");return ExitCode::from(78);}
    let catalog=match production_catalog::Catalog::from_env(){Ok(value)=>Arc::new(value),Err(error)=>{eprintln!("mcu-server catalog configuration: {error}");return ExitCode::from(78);}};
    if let Err(error)=production_shape::ResultShape::from_env(){eprintln!("mcu-server result configuration: {error}");return ExitCode::from(78);}
    let _recovered=mcu_engine::substitutions::recover_abandoned();
    let telemetry=match TelemetryConfig::new("mcu-server").and_then(Telemetry::start){Ok(value)=>value,Err(error)=>{eprintln!("mcu-server telemetry setup failed: {error}");return ExitCode::from(70);}};
    let mut process=telemetry.process_guard();telemetry.event(Level::Info,"server_start",None).label("mode",SafeLabel::from_static(mode)).emit();
    let observation_ttl=std::env::var("MACOS_COMPUTER_USE_MIGRATION_OBSERVATION_TTL_MS").ok().and_then(|value|value.parse::<u64>().ok()).map(|value|Duration::from_millis(value.clamp(50,60_000))).unwrap_or(Duration::from_secs(60));
    let(engine,remote_engine):(Arc<dyn EngineService>,Option<EngineSocketClient>)=match &socket{
        Some(path)=>{let timeout=std::env::var("MACOS_COMPUTER_USE_ENGINE_REQUEST_TIMEOUT_MS").ok().and_then(|value|value.parse::<u64>().ok()).map(|value|Duration::from_millis(value.clamp(50,305_000))).unwrap_or(Duration::from_secs(65));let remote=EngineSocketClient::with_limits(path.clone(),timeout,DEFAULT_ENGINE_FRAME_BYTES);(Arc::new(remote.clone()),Some(remote))},
        None=>(Arc::new(LocalEngine::with_observation_ttl(telemetry.clone(),observation_ttl)),None),
    };
    if connected{
        let ready=if worker{worker_control::health(engine.clone()).await.map(|_|()).map_err(|error|error.message)}else{engine.snapshot(TraceContext::root().with_benchmark_env()).map(|_|()).map_err(|error|error.to_string())};
        if let Err(error)=ready{eprintln!("connected mcu-server could not reach app-owned engine: {error}");let _=telemetry.shutdown(Duration::from_secs(1));return ExitCode::from(78);}
    }
    let factory=runtime_session::SessionFactory{telemetry:telemetry.clone(),engine,remote_engine,socket,migration_probe,catalog};
    let outcome=if let Some(path)=daemon {worker_daemon::run(factory,path).await}
    else{
        let session_id=std::env::var("MACOS_COMPUTER_USE_ENGINE_SESSION_ID").ok().filter(|value|!value.is_empty()&&value.len()<=128&&value.bytes().all(|byte|byte.is_ascii_alphanumeric()||matches!(byte,b'.'|b'-'|b'_'|b':'))).unwrap_or_else(||Uuid::new_v4().to_string());
        if worker_stdio{
            let shutdown=CancellationToken::new();let signal_token=shutdown.clone();
            let signal=tokio::spawn(async move{runtime_session::stop_signal().await;signal_token.cancel();});
            let result=worker_control::serve(factory,tokio::io::stdin(),tokio::io::stdout(),shutdown,None,Some(session_id)).await.map(|_|());signal.abort();result
        }else{match factory.create(session_id).await{Ok(server)=>run_mcp_session(server).await,Err(error)=>Err(error)}}
    };
    telemetry.event(if outcome.is_ok(){Level::Info}else{Level::Error},"server_stop",None).flag("clean",outcome.is_ok()).emit();
    let _=telemetry.shutdown(Duration::from_secs(1));
    match outcome{Ok(())=>{process.mark_clean();ExitCode::SUCCESS},Err(error)=>{eprintln!("mcu-server failed: {error}");ExitCode::from(70)}}
}

async fn run_mcp_session(server:MigrationServer)->Result<(),String>{
    let stdin=LifetimeStdin{inner:tokio::io::stdin(),lifetime:server.lifetime.clone()};
    let initialization=server.clone().serve((stdin,tokio::io::stdout()));tokio::pin!(initialization);
    let service=tokio::select!{
        result=&mut initialization=>result.map_err(|error|error.to_string()),
        _=runtime_session::stop_signal()=>Err("MCP initialization interrupted".into()),
    };
    let service=match service{Ok(service)=>service,Err(error)=>{server.lifetime.cancel();runtime_session::cleanup(server).await?;return Err(error);}};
    let cancellation=service.cancellation_token();let lifetime=server.lifetime.clone();
    let signal=tokio::spawn(async move{runtime_session::stop_signal().await;lifetime.cancel();cancellation.cancel();});
    let outcome=service.waiting().await.map_err(|error|error.to_string());signal.abort();
    server.lifetime.cancel();runtime_session::cleanup(server).await?;outcome.map(|_|())
}

struct LifetimeStdin{inner:tokio::io::Stdin,lifetime:CancellationToken}
impl tokio::io::AsyncRead for LifetimeStdin{
    fn poll_read(self:std::pin::Pin<&mut Self>,context:&mut std::task::Context<'_>,buffer:&mut tokio::io::ReadBuf<'_>)->std::task::Poll<std::io::Result<()>>{
        let this=self.get_mut();let before=buffer.filled().len();let had_capacity=buffer.remaining()>0;
        let result=tokio::io::AsyncRead::poll_read(std::pin::Pin::new(&mut this.inner),context,buffer);
        if matches!(result,std::task::Poll::Ready(Ok(())))&&had_capacity&&buffer.filled().len()==before{this.lifetime.cancel();}
        result
    }
}
