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

pub(super) async fn run(factory: SessionFactory, path: PathBuf) -> Result<(), String> {
    let (listener, _owner) = bind(&path)?;
    let shutdown = CancellationToken::new();
    let mut sessions = tokio::task::JoinSet::new();
    let mut failure = None;
    let signal_shutdown = shutdown.clone();
    let signal = tokio::spawn(async move {
        super::runtime_session::stop_signal().await;
        signal_shutdown.cancel();
    });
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
