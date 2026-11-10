#[tokio::main]
async fn main() -> ExitCode {
    let arguments:Vec<_>=std::env::args_os().skip(1).collect();
    let adapter_check=arguments.len()==1&&arguments[0]==std::ffi::OsStr::new("--capture-artifact-adapter-check");
    if adapter_check&&std::env::var("MACOS_COMPUTER_USE_E2E_VM").as_deref()!=Ok("1"){eprintln!("capture artifact adapter check is VM-only");return ExitCode::from(78);}
    if arguments.len()==1 && arguments[0]==std::ffi::OsStr::new("--pasteboard-lease-child") {return ExitCode::from(u8::try_from(mcu_engine::clipboard_lease_child()).unwrap_or(70));}
    if arguments.len()==1 && arguments[0]==std::ffi::OsStr::new("--clipboard-child") {return ExitCode::from(u8::try_from(mcu_engine::clipboard_child()).unwrap_or(70));}
    if arguments.len()==1 && arguments[0]==std::ffi::OsStr::new("--substitution-guard") {return ExitCode::from(u8::try_from(mcu_engine::substitutions::run_guard_stdio()).unwrap_or(70));}
    if arguments.iter().any(|arg|arg==std::ffi::OsStr::new("--catalog")){
        let client=arguments.iter().position(|arg|arg==std::ffi::OsStr::new("--client")).and_then(|index|arguments.get(index+1)).and_then(|name|name.to_str()).unwrap_or("tool-budget");
        return match production_catalog::Catalog::from_env().and_then(|catalog|production_shape::ResultShape::from_env().map(|shape|catalog.list(shape.single_form(client)))){
            Ok(tools)=>{
                let mut report=serde_json::json!({"tools":tools,"instructions":production_catalog::INSTRUCTIONS});
                if arguments.iter().any(|arg|arg==std::ffi::OsStr::new("--documentation")){
                    match native_documentation::manifest(){
                        Ok(documentation)=>report["documentation"]=documentation,
                        Err(error)=>{eprintln!("documentation manifest: {}",error.message);return ExitCode::from(78);}
                    }
                }
                println!("{report}");ExitCode::SUCCESS
            },
            Err(error)=>{eprintln!("mcu-server catalog configuration: {error}");ExitCode::from(78)},
        };
    }
    let daemon=arguments.iter().position(|arg|arg==std::ffi::OsStr::new("--daemon")).and_then(|index|arguments.get(index+1)).map(PathBuf::from);
    if arguments.iter().any(|arg|arg==std::ffi::OsStr::new("--daemon"))&&daemon.is_none(){eprintln!("--daemon requires a private absolute socket path");return ExitCode::from(78);}
    let worker_stdio=arguments.iter().any(|arg|arg==std::ffi::OsStr::new("--worker-stdio")||arg==std::ffi::OsStr::new("--stdio"));
    let worker=worker_stdio||daemon.is_some();
    if worker{if let Err(error)=worker_daemon::validate_flags(&arguments){eprintln!("{error}");return ExitCode::from(78);}}
    else if !arguments.is_empty()&&!adapter_check{eprintln!("unknown mcu-server argument");return ExitCode::from(78);}
    if worker_stdio&&daemon.is_some(){eprintln!("worker stdio and daemon modes are mutually exclusive");return ExitCode::from(78);}
    if worker&&let Err(error)=worker_identity::identity(){eprintln!("worker identity unavailable: {error}");return ExitCode::from(78);}
    let migration_probe=!adapter_check&&std::env::var("MACOS_COMPUTER_USE_MIGRATION_PROBE").as_deref()==Ok("1");
    let connected=std::env::var("MACOS_COMPUTER_USE_RUST_CONNECTED_SERVER").as_deref()==Ok("1")||worker||adapter_check;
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
    if !worker && let Some(remote)=&remote_engine { remote.enable_capture_artifact_output(); }
    let mut engine_owner=None;
    if connected{
        let ready=if worker{
            worker_control::health(engine.clone()).await.map(|health|{engine_owner=worker_daemon::engine_owner(&health);}).map_err(|error|error.message)
        }else{
            let remote=remote_engine.clone().expect("connected MCP engine");
            bind_mcp_engine(remote,telemetry.clone()).await
        };
        if let Err(error)=ready{eprintln!("connected mcu-server could not reach app-owned engine: {error}");let _=telemetry.shutdown(Duration::from_secs(1));return ExitCode::from(78);}
    }
    let factory=runtime_session::SessionFactory{telemetry:telemetry.clone(),engine,remote_engine,socket,migration_probe,catalog};
    let outcome=if let Some(path)=daemon {worker_daemon::run(factory,path,engine_owner).await}
    else{
        let session_id=std::env::var("MACOS_COMPUTER_USE_ENGINE_SESSION_ID").ok().filter(|value|!value.is_empty()&&value.len()<=128&&value.bytes().all(|byte|byte.is_ascii_alphanumeric()||matches!(byte,b'.'|b'-'|b'_'|b':'))).unwrap_or_else(||Uuid::new_v4().to_string());
        if worker_stdio{
            let shutdown=CancellationToken::new();let signal_token=shutdown.clone();
            let signal=tokio::spawn(async move{runtime_session::stop_signal().await;signal_token.cancel();});
            let result=worker_control::serve(factory,tokio::io::stdin(),tokio::io::stdout(),shutdown,None,Some(session_id)).await.map(|_|());signal.abort();result
        }else{match factory.create(session_id).await{Ok(server)=>if adapter_check{let result=server.capture_artifact_adapter_check().await;let cleanup=runtime_session::cleanup(server).await;result.and(cleanup)}else{run_mcp_session(server).await},Err(error)=>Err(error)}}
    };
    telemetry.event(if outcome.is_ok(){Level::Info}else{Level::Error},"server_stop",None).flag("clean",outcome.is_ok()).emit();
    let _=telemetry.shutdown(Duration::from_secs(1));
    match outcome{Ok(())=>{process.mark_clean();ExitCode::SUCCESS},Err(error)=>{eprintln!("mcu-server failed: {error}");ExitCode::from(70)}}
}

async fn bind_mcp_engine(
    remote: EngineSocketClient,
    telemetry: mcu_telemetry::Telemetry,
) -> Result<(), String> {
    let probe = remote.clone();
    let owner = tokio::task::spawn_blocking(move || {
        let owner = probe.bind_reported_owner()?;
        probe.snapshot(TraceContext::root().with_benchmark_env())?;
        Ok::<_, EngineError>(owner)
    })
    .await
    .map_err(|error| error.to_string())?
    .map_err(|error| error.to_string())?;
    let exited = CancellationToken::new();
    worker_daemon::watch_engine_owner(owner, exited.clone())?;
    tokio::spawn(async move {
        exited.cancelled().await;
        remote.mark_owner_lost();
        telemetry.event(Level::Warn, "engine_owner_exited", None).emit();
    });
    Ok(())
}

async fn run_mcp_session(server:MigrationServer)->Result<(),String>{
    // The native-host framing helpers duplicate pipe/socket descriptors into Tokio's reactor.
    // Reuse that proven transport boundary so an output abort can wake a blocked MCP writer.
    // Other stdio descriptor types keep the legacy transport and suppress progress explicitly.
    let reactor=stdio_is_reactor_compatible();
    type StdioStreams = (Box<dyn tokio::io::AsyncRead+Unpin+Send>, Box<dyn tokio::io::AsyncWrite+Unpin+Send>);
    let streams:Result<StdioStreams,String>=if reactor{
        (||Ok((mcu_browser::native::stdin_transport().map_err(|_|"MCP stdin reactor setup failed".to_string())?,
         mcu_browser::native::stdout_transport().map_err(|_|"MCP stdout reactor setup failed".to_string())?)))()
    }else{Ok((Box::new(tokio::io::stdin()),Box::new(tokio::io::stdout())))};
    let (input,output)=match streams{Ok(streams)=>streams,Err(error)=>{server.lifetime.cancel();runtime_session::cleanup(server).await?;return Err(error);}};
    server.mcp_progress_supported.store(reactor,std::sync::atomic::Ordering::Release);
    let stdin=LifetimeStdin{inner:input,lifetime:server.lifetime.clone()};
    let stdout=AbortableMcpOutput::new(output,server.mcp_abort.clone(),server.lifetime.clone(),server.telemetry.clone());
    let inner=rmcp::transport::async_rw::AsyncRwTransport::<rmcp::RoleServer,_,_>::new(stdin,stdout);
    let loss_exit=CancellationToken::new();
    let transport=mcp_progress_transport::TrackedMcpTransport{inner,registry:server.progress_registry.clone(),abort:server.mcp_abort.clone(),lifetime:server.lifetime.clone(),gate:Arc::new(mcp_progress_transport::WriteGate::default()),telemetry:server.telemetry.clone(),engine:server.remote_engine.clone(),loss_exit:loss_exit.clone()};
    let initialization=server.clone().serve(transport);tokio::pin!(initialization);
    let service=tokio::select!{
        result=&mut initialization=>result.map_err(|error|error.to_string()),
        _=runtime_session::stop_signal()=>Err("MCP initialization interrupted".into()),
    };
    let service=match service{Ok(service)=>service,Err(error)=>{server.lifetime.cancel();runtime_session::cleanup(server).await?;return Err(error);}};
    let cancellation=service.cancellation_token();let lifetime=server.lifetime.clone();
    let signal=tokio::spawn(async move{runtime_session::stop_signal().await;lifetime.cancel();cancellation.cancel();});
    let abort=server.mcp_abort.clone();let abort_cancellation=service.cancellation_token();let abort_lifetime=server.lifetime.clone();
    let abort_task=tokio::spawn(async move{abort.cancelled().await;abort_lifetime.cancel();abort_cancellation.cancel();});
    let loss_cancellation=service.cancellation_token();
    let loss_task=tokio::spawn(async move{loss_exit.cancelled().await;loss_cancellation.cancel();});
    let outcome=service.waiting().await.map_err(|error|error.to_string());signal.abort();abort_task.abort();loss_task.abort();
    let aborted=server.mcp_abort.is_cancelled();
    server.lifetime.cancel();runtime_session::cleanup(server).await?;
    if aborted{Err("MCP session aborted; observe before deciding and do not replay".into())}else{outcome.map(|_|())}
}

fn stdio_is_reactor_compatible()->bool{
    [libc::STDIN_FILENO,libc::STDOUT_FILENO].into_iter().all(|fd|{
        let mut stat=std::mem::MaybeUninit::<libc::stat>::uninit();
        // SAFETY: fstat writes exactly one stat object and neither changes the descriptor.
        if unsafe{libc::fstat(fd,stat.as_mut_ptr())}!=0{return false;}
        // SAFETY: the successful fstat initialized the complete structure.
        let kind=unsafe{stat.assume_init()}.st_mode&libc::S_IFMT;
        kind==libc::S_IFIFO||kind==libc::S_IFSOCK
    })
}

struct AbortableMcpOutput{
    inner:Box<dyn tokio::io::AsyncWrite+Unpin+Send>,
    abort:std::pin::Pin<Box<dyn std::future::Future<Output=()>+Send>>,
    abort_token:CancellationToken,
    lifetime:CancellationToken,
    telemetry:Telemetry,
    boundary:bool,
    partial:Option<PartialProgress>,
}
struct PartialProgress{ticket:Arc<mcp_progress_transport::ProgressTicket>,remaining:usize,deadline:std::pin::Pin<Box<tokio::time::Sleep>>}
impl AbortableMcpOutput{
    fn new(inner:Box<dyn tokio::io::AsyncWrite+Unpin+Send>,abort:CancellationToken,lifetime:CancellationToken,telemetry:Telemetry)->Self{
        Self{inner,abort:Box::pin(abort.clone().cancelled_owned()),abort_token:abort,lifetime,telemetry,boundary:true,partial:None}
    }
    fn canceled(&mut self,cx:&mut std::task::Context<'_>)->bool{
        self.abort.as_mut().poll(cx).is_ready()
    }
}
impl tokio::io::AsyncWrite for AbortableMcpOutput{
    fn poll_write(mut self:std::pin::Pin<&mut Self>,cx:&mut std::task::Context<'_>,bytes:&[u8])->std::task::Poll<std::io::Result<usize>>{
        if self.canceled(cx){return std::task::Poll::Ready(Err(std::io::Error::new(std::io::ErrorKind::BrokenPipe,"MCP output aborted")));}
        if let Some(partial)=&mut self.partial{
            if partial.deadline.as_mut().poll(cx).is_ready(){
                self.telemetry.event(Level::Warn,"mcp_progress_partial_aborted",None).emit();
                self.abort_token.cancel();self.lifetime.cancel();
                return std::task::Poll::Ready(Err(std::io::Error::new(std::io::ErrorKind::TimedOut,"partial MCP progress write timed out")));
            }
            let remaining=partial.remaining;
            let result=std::pin::Pin::new(&mut self.inner).poll_write(cx,&bytes[..bytes.len().min(remaining)]);
            if let std::task::Poll::Ready(Ok(count))=&result{
                if *count==0{return result;}
                let partial=self.partial.as_mut().expect("partial progress");partial.remaining-=*count;
                if partial.remaining==0{partial.ticket.finished();self.partial=None;self.boundary=true;}
            }
            return result;
        }
        // `FramedWrite.send` encodes a full newline-terminated message before polling this
        // writer. Restrict each poll to one frame, including any earlier SDK error bytes.
        let length=bytes.iter().position(|byte|*byte==b'\n').map_or(bytes.len(),|end|end+1);
        let frame=&bytes[..length];
        if self.boundary&&let Some(ticket)=mcp_progress_transport::writing_progress()
            &&ticket.matches(bytes)==Some(length){
            let Some(start_guard)=ticket.start_guard() else{
                self.abort_token.cancel();self.lifetime.cancel();
                return std::task::Poll::Ready(Err(std::io::Error::other("MCP progress start lock unavailable")));
            };
            if ticket.is_suppressed(){ticket.dropped();return std::task::Poll::Ready(Ok(length));}
            match ticket.start(){
                Ok(true)=>{},
                // Suppression won the compare-exchange before any byte of this exact frame
                // started. Consume only this optional frame; terminal output remains safe.
                Ok(false)=>{ticket.dropped();return std::task::Poll::Ready(Ok(length));},
                Err(())=>{self.abort_token.cancel();self.lifetime.cancel();return std::task::Poll::Ready(Err(std::io::Error::other("invalid MCP progress writer state")));}
            }
            let result=match std::pin::Pin::new(&mut self.inner).poll_write(cx,frame){
                std::task::Poll::Pending=>{ticket.dropped();std::task::Poll::Ready(Ok(length))},
                std::task::Poll::Ready(Ok(count)) if count==length=>{self.telemetry.event(Level::Debug,"mcp_progress_frame_started",None).emit();ticket.finished();self.boundary=true;std::task::Poll::Ready(Ok(count))},
                std::task::Poll::Ready(Ok(count)) if count>0=>{self.telemetry.event(Level::Debug,"mcp_progress_frame_started",None).emit();self.telemetry.event(Level::Debug,"mcp_progress_partial_started",None).emit();ticket.partial();self.boundary=false;self.partial=Some(PartialProgress{ticket:ticket.clone(),remaining:length-count,deadline:Box::pin(tokio::time::sleep(Duration::from_secs(1)))});std::task::Poll::Ready(Ok(count))},
                other=>{self.abort_token.cancel();self.lifetime.cancel();other}
            };
            drop(start_guard);return result;
        }
        let result=std::pin::Pin::new(&mut self.inner).poll_write(cx,frame);
        if let std::task::Poll::Ready(Ok(count))=&result&&*count>0{self.boundary=frame[*count-1]==b'\n';}
        result
    }
    fn poll_flush(mut self:std::pin::Pin<&mut Self>,cx:&mut std::task::Context<'_>)->std::task::Poll<std::io::Result<()>>{
        if self.canceled(cx){return std::task::Poll::Ready(Err(std::io::Error::new(std::io::ErrorKind::BrokenPipe,"MCP output aborted")));}
        std::pin::Pin::new(&mut self.inner).poll_flush(cx)
    }
    fn poll_shutdown(mut self:std::pin::Pin<&mut Self>,cx:&mut std::task::Context<'_>)->std::task::Poll<std::io::Result<()>>{
        if self.canceled(cx){return std::task::Poll::Ready(Err(std::io::Error::new(std::io::ErrorKind::BrokenPipe,"MCP output aborted")));}
        std::pin::Pin::new(&mut self.inner).poll_shutdown(cx)
    }
}

struct LifetimeStdin{inner:Box<dyn tokio::io::AsyncRead+Unpin+Send>,lifetime:CancellationToken}
impl tokio::io::AsyncRead for LifetimeStdin{
    fn poll_read(self:std::pin::Pin<&mut Self>,context:&mut std::task::Context<'_>,buffer:&mut tokio::io::ReadBuf<'_>)->std::task::Poll<std::io::Result<()>>{
        let this=self.get_mut();let before=buffer.filled().len();let had_capacity=buffer.remaining()>0;
        let result=tokio::io::AsyncRead::poll_read(std::pin::Pin::new(&mut this.inner),context,buffer);
        if matches!(result,std::task::Poll::Ready(Ok(())))&&had_capacity&&buffer.filled().len()==before{this.lifetime.cancel();}
        result
    }
}
