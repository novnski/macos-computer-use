use super::runtime_session::SessionFactory;
use std::{
    fs::OpenOptions,
    io::{Seek, Write},
    os::fd::AsRawFd,
    os::unix::fs::{FileTypeExt, MetadataExt, OpenOptionsExt, PermissionsExt},
    path::{Path, PathBuf},
};
use tokio_util::sync::CancellationToken;

struct SocketOwner {
    path: PathBuf,
    identity: (u64, u64),
    _lock: std::fs::File,
}
impl Drop for SocketOwner {
    fn drop(&mut self) {
        if std::fs::symlink_metadata(&self.path)
            .ok()
            .is_some_and(|metadata| {
                metadata.file_type().is_socket()
                    && (metadata.dev(), metadata.ino()) == self.identity
            })
        {
            let _ = std::fs::remove_file(&self.path);
        }
    }
}

pub(super) fn validate_flags(arguments: &[std::ffi::OsString]) -> Result<(), String> {
    let mut index = 0;
    while index < arguments.len() {
        let argument = arguments[index]
            .to_str()
            .ok_or("worker arguments must be UTF-8")?;
        match argument {
            "--worker-stdio" | "--stdio" => {}
            "--daemon" => {
                index += 1;
                if index >= arguments.len() {
                    return Err("--daemon requires an absolute socket path".into());
                }
            }
            "--activity-dir" | "--e2e-shortcuts-cli" | "--e2e-keep-awake-idle" => {
                index += 1;
                let value = arguments
                    .get(index)
                    .ok_or_else(|| format!("{argument} needs a value"))?;
                let variable = match argument {
                    "--activity-dir" => "MACOS_COMPUTER_USE_ACTIVITY_DIR",
                    "--e2e-shortcuts-cli" => "MACOS_COMPUTER_USE_E2E_SHORTCUTS_CLI",
                    _ => "MACOS_COMPUTER_USE_E2E_KEEP_AWAKE_IDLE_S",
                };
                if std::env::var_os(variable).as_ref() != Some(value) {
                    return Err(format!(
                        "{argument} must be configured on the app launcher through {variable}"
                    ));
                }
            }
            "--e2e-test-grants" | "--e2e-reduce-motion" | "--activity-off" => {
                let (variable, expected) = match argument {
                    "--e2e-test-grants" => ("MACOS_COMPUTER_USE_E2E_TEST_GRANTS", "1"),
                    "--e2e-reduce-motion" => ("MACOS_COMPUTER_USE_E2E_REDUCE_MOTION", "1"),
                    _ => ("MACOS_COMPUTER_USE_ACTIVITY", "off"),
                };
                if std::env::var(variable).as_deref() != Ok(expected) {
                    return Err(format!(
                        "{argument} must be configured on the app launcher through {variable}"
                    ));
                }
            }
            _ => return Err(format!("unknown worker argument: {argument}")),
        }
        index += 1;
    }
    Ok(())
}

fn bind(path: &Path) -> Result<(tokio::net::UnixListener, SocketOwner), String> {
    if !path.is_absolute() {
        return Err("worker daemon socket must be absolute".into());
    }
    let parent = path.parent().ok_or("worker socket has no parent")?;
    let mut builder = std::fs::DirBuilder::new();
    builder.recursive(true);
    use std::os::unix::fs::DirBuilderExt;
    builder.mode(0o700);
    builder.create(parent).map_err(|error| error.to_string())?;
    let uid = unsafe { libc::geteuid() };
    let directory = std::fs::symlink_metadata(parent).map_err(|error| error.to_string())?;
    if !directory.is_dir() || directory.uid() != uid || directory.permissions().mode() & 0o077 != 0
    {
        return Err("worker socket directory must be owned, private and non-symlinked".into());
    }
    let lock_path = PathBuf::from(format!("{}.lock", path.display()));
    let mut lock = OpenOptions::new()
        .create(true)
        .truncate(false)
        .read(true)
        .write(true)
        .mode(0o600)
        .custom_flags(libc::O_NOFOLLOW)
        .open(lock_path)
        .map_err(|error| error.to_string())?;
    let metadata = lock.metadata().map_err(|error| error.to_string())?;
    if !metadata.is_file() || metadata.uid() != uid || metadata.mode() & 0o077 != 0 {
        return Err("worker daemon lock is not an owned private file".into());
    }
    if unsafe { libc::flock(lock.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) } != 0 {
        return Err("worker daemon is already running".into());
    }
    let start = super::worker_identity::process_start()
        .ok_or("worker process start identity unavailable")?;
    lock.set_len(0).map_err(|error| error.to_string())?;
    lock.rewind().map_err(|error| error.to_string())?;
    writeln!(lock, "{} {}", std::process::id(), start).map_err(|error| error.to_string())?;
    match std::fs::symlink_metadata(path) {
        Ok(metadata) => {
            if !metadata.file_type().is_socket() || metadata.uid() != uid {
                return Err("worker socket conflicts with an unowned path".into());
            }
            if std::os::unix::net::UnixStream::connect(path).is_ok() {
                return Err("worker socket is already serving clients".into());
            }
            std::fs::remove_file(path).map_err(|error| error.to_string())?;
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
        Err(error) => return Err(error.to_string()),
    }
    let listener = tokio::net::UnixListener::bind(path).map_err(|error| error.to_string())?;
    std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600))
        .map_err(|error| error.to_string())?;
    let metadata = std::fs::symlink_metadata(path).map_err(|error| error.to_string())?;
    Ok((
        listener,
        SocketOwner {
            path: path.to_owned(),
            identity: (metadata.dev(), metadata.ino()),
            _lock: lock,
        },
    ))
}

/// The app process that owns the engine this daemon's sessions are bound to, from its health.
pub(super) fn engine_owner(health: &serde_json::Value) -> Option<(i32, u64)> {
    let pid = i32::try_from(health["pid"].as_i64()?)
        .ok()
        .filter(|pid| *pid > 0)?;
    let start = health["processStart"].as_u64().filter(|start| *start > 0)?;
    Some((pid, start))
}

/// Sessions are bound to one engine and never move to another, so the daemon never relaunches
/// it. When the engine's owner exits, `exited` is cancelled: the daemon stops serving and removes
/// its socket, and the next client start launches a fresh daemon and worker.
#[cfg(target_os = "macos")]
pub(super) fn watch_engine_owner(
    (pid, start): (i32, u64),
    exited: CancellationToken,
) -> Result<(), String> {
    // SAFETY: kqueue takes no arguments and returns a new descriptor this function owns.
    let queue = unsafe { libc::kqueue() };
    if queue < 0 {
        return Err(std::io::Error::last_os_error().to_string());
    }
    let change = libc::kevent {
        ident: pid as libc::uintptr_t,
        filter: libc::EVFILT_PROC,
        flags: libc::EV_ADD | libc::EV_ONESHOT,
        fflags: libc::NOTE_EXIT,
        data: 0,
        udata: std::ptr::null_mut(),
    };
    // SAFETY: one valid change record is registered and no events are read.
    let registered = unsafe {
        libc::kevent(
            queue,
            &raw const change,
            1,
            std::ptr::null_mut(),
            0,
            std::ptr::null(),
        )
    };
    let error = std::io::Error::last_os_error();
    // A PID names a process only while it lives: confirm the registered PID is still the owner
    // that answered health. ESRCH or another start time means that owner already exited.
    let gone = registered < 0 && error.raw_os_error() == Some(libc::ESRCH)
        || registered >= 0 && super::worker_identity::process_start_of(pid) != Some(start);
    if registered < 0 && !gone {
        // SAFETY: queue is this function's open descriptor.
        unsafe { libc::close(queue) };
        return Err(error.to_string());
    }
    if gone {
        // SAFETY: queue is this function's open descriptor.
        unsafe { libc::close(queue) };
        exited.cancel();
        return Ok(());
    }
    std::thread::Builder::new()
        .name("mcu-engine-owner-watch".into())
        .spawn(move || {
            loop {
                // SAFETY: an all-zero kevent is a valid output record.
                let mut event: libc::kevent = unsafe { std::mem::zeroed() };
                // SAFETY: reads at most one event into `event` from the owned queue.
                let count = unsafe {
                    libc::kevent(
                        queue,
                        std::ptr::null(),
                        0,
                        &raw mut event,
                        1,
                        std::ptr::null(),
                    )
                };
                if count > 0 && event.fflags & libc::NOTE_EXIT != 0 {
                    exited.cancel();
                    break;
                }
                if count < 0
                    && std::io::Error::last_os_error().kind() != std::io::ErrorKind::Interrupted
                {
                    // Watching failed; keep serving rather than guess that the owner exited.
                    break;
                }
            }
            // SAFETY: queue is this thread's open descriptor.
            unsafe { libc::close(queue) };
        })
        .map(|_| ())
        .map_err(|error| error.to_string())
}

#[cfg(not(target_os = "macos"))]
pub(super) fn watch_engine_owner(
    _owner: (i32, u64),
    _exited: CancellationToken,
) -> Result<(), String> {
    Ok(())
}

pub(super) async fn run(
    factory: SessionFactory,
    path: PathBuf,
    engine_owner: Option<(i32, u64)>,
) -> Result<(), String> {
    let (listener, mut owner) = bind(&path)?;
    if let Some((pid, start)) = engine_owner {
        // Clients that end an unresponsive daemon end the engine it serves too (worker-health
        // item 8): a stuck engine owner would otherwise outlive it and block the next start.
        writeln!(owner._lock, "engine {pid} {start}").map_err(|error| error.to_string())?;
    }
    let shutdown = CancellationToken::new();
    let mut sessions = tokio::task::JoinSet::new();
    let mut failure = None;
    let signal_shutdown = shutdown.clone();
    let signal = tokio::spawn(async move {
        super::runtime_session::stop_signal().await;
        signal_shutdown.cancel();
    });
    let owner_exited = CancellationToken::new();
    if let Some(engine_owner) = engine_owner {
        watch_engine_owner(engine_owner, owner_exited.clone())?;
    }
    let exit_on_owner = {
        let owner_exited = owner_exited.clone();
        let shutdown = shutdown.clone();
        let telemetry = factory.telemetry.clone();
        let remote = factory.remote_engine.clone();
        tokio::spawn(async move {
            owner_exited.cancelled().await;
            if let Some(remote) = &remote {
                remote.mark_owner_lost();
            }
            telemetry
                .event(mcu_telemetry::Level::Warn, "engine_owner_exited", None)
                .emit();
            shutdown.cancel();
        })
    };
    let slots = std::sync::Arc::new(tokio::sync::Semaphore::new(64));
    let readers = std::sync::Arc::new(tokio::sync::Semaphore::new(128));
    loop {
        tokio::select! {
            _=shutdown.cancelled()=>break,
            received=listener.accept()=>{
                let(stream,_)=match received{Ok(stream)=>stream,Err(error)=>{failure=Some(error.to_string());break;}};
                if stream.peer_cred().map(|peer|peer.uid()).ok()!=Some(unsafe{libc::geteuid()}){continue;}
                let Ok(reader)=readers.clone().try_acquire_owned()else{continue;};
                let factory=factory.clone();let connection_shutdown=shutdown.clone();
                let slots=slots.clone();
                sessions.spawn(async move{
                    let _reader=reader;
                    let(input,output)=stream.into_split();
                    if super::worker_control::serve(factory,input,output,connection_shutdown.clone(),Some(slots),None).await?{connection_shutdown.cancel();}
                    Ok::<_,String>(())
                });
            }
            Some(result)=sessions.join_next(),if !sessions.is_empty()=>{match result{Ok(Ok(()))=>{},Ok(Err(error))=>{failure=Some(error);},Err(error)=>{failure=Some(error.to_string());}}}
        }
    }
    shutdown.cancel();
    // Accept nothing more: a client must not connect to a daemon that will never serve it, while
    // its old sessions finish their cleanup.
    drop(listener);
    drop(owner);
    exit_on_owner.abort();
    while let Some(result) = sessions.join_next().await {
        match result {
            Ok(Ok(())) => {}
            Ok(Err(error)) => {
                failure = Some(error);
            }
            Err(error) => {
                failure = Some(error.to_string());
            }
        }
    }
    signal.abort();
    if let Some(error) = failure {
        Err(error)
    } else {
        Ok(())
    }
}
