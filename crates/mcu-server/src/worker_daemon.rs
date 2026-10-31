use super::runtime_session::SessionFactory;
use std::{fs::OpenOptions,io::{Seek,Write},os::fd::AsRawFd,os::unix::fs::{FileTypeExt,MetadataExt,OpenOptionsExt,PermissionsExt},path::{Path,PathBuf}};
use tokio_util::sync::CancellationToken;

struct SocketOwner{path:PathBuf,_lock:std::fs::File}
impl Drop for SocketOwner{fn drop(&mut self){let _=std::fs::remove_file(&self.path);}}

fn bind(path:&Path)->Result<(tokio::net::UnixListener,SocketOwner),String>{
    if !path.is_absolute(){return Err("worker daemon socket must be absolute".into());}
    let parent=path.parent().ok_or("worker socket has no parent")?;
    let mut builder=std::fs::DirBuilder::new();builder.recursive(true);
    use std::os::unix::fs::DirBuilderExt;builder.mode(0o700);builder.create(parent).map_err(|error|error.to_string())?;
    let uid=unsafe{libc::geteuid()};
    let directory=std::fs::symlink_metadata(parent).map_err(|error|error.to_string())?;
    if !directory.is_dir()||directory.uid()!=uid||directory.permissions().mode()&0o077!=0{return Err("worker socket directory must be owned, private and non-symlinked".into());}
    let lock_path=PathBuf::from(format!("{}.lock",path.display()));
    let mut lock=OpenOptions::new().create(true).truncate(false).read(true).write(true).mode(0o600).custom_flags(libc::O_NOFOLLOW).open(lock_path).map_err(|error|error.to_string())?;
    let metadata=lock.metadata().map_err(|error|error.to_string())?;
    if !metadata.is_file()||metadata.uid()!=uid||metadata.mode()&0o077!=0{return Err("worker daemon lock is not an owned private file".into());}
    if unsafe{libc::flock(lock.as_raw_fd(),libc::LOCK_EX|libc::LOCK_NB)}!=0{return Err("worker daemon is already running".into());}
    lock.set_len(0).map_err(|error|error.to_string())?;lock.rewind().map_err(|error|error.to_string())?;writeln!(lock,"{}",std::process::id()).map_err(|error|error.to_string())?;
    match std::fs::symlink_metadata(path){
        Ok(metadata)=>{
            if !metadata.file_type().is_socket()||metadata.uid()!=uid{return Err("worker socket conflicts with an unowned path".into());}
            if std::os::unix::net::UnixStream::connect(path).is_ok(){return Err("worker socket is already serving clients".into());}
            std::fs::remove_file(path).map_err(|error|error.to_string())?;
        }
        Err(error)if error.kind()==std::io::ErrorKind::NotFound=>{},
        Err(error)=>return Err(error.to_string()),
    }
    let listener=tokio::net::UnixListener::bind(path).map_err(|error|error.to_string())?;
    std::fs::set_permissions(path,std::fs::Permissions::from_mode(0o600)).map_err(|error|error.to_string())?;
    Ok((listener,SocketOwner{path:path.to_owned(),_lock:lock}))
}

pub(super) async fn run(factory:SessionFactory,path:PathBuf)->Result<(),String>{
    let(listener,_owner)=bind(&path)?;let shutdown=CancellationToken::new();let mut sessions=tokio::task::JoinSet::new();let mut failure=None;
    let signal_shutdown=shutdown.clone();let signal=tokio::spawn(async move{super::runtime_session::stop_signal().await;signal_shutdown.cancel();});
    let slots=std::sync::Arc::new(tokio::sync::Semaphore::new(64));
    loop{
        tokio::select!{
            _=shutdown.cancelled()=>break,
            received=listener.accept()=>{
                let(stream,_)=match received{Ok(stream)=>stream,Err(error)=>{failure=Some(error.to_string());break;}};
                if stream.peer_cred().map(|peer|peer.uid()).ok()!=Some(unsafe{libc::geteuid()}){continue;}
                let Ok(slot)=slots.clone().try_acquire_owned()else{continue;};
                let factory=factory.clone();let connection_shutdown=shutdown.clone();
                sessions.spawn(async move{
                    let _slot=slot;
                    let server=factory.create(uuid::Uuid::new_v4().to_string()).await?;
                    let(input,output)=stream.into_split();
                    if super::worker_transport::serve(server,input,output,connection_shutdown.clone()).await?{connection_shutdown.cancel();}
                    Ok::<_,String>(())
                });
            }
            Some(result)=sessions.join_next(),if !sessions.is_empty()=>{match result{Ok(Ok(()))=>{},Ok(Err(error))=>{failure=Some(error);},Err(error)=>{failure=Some(error.to_string());}}}
        }
    }
    shutdown.cancel();
    while let Some(result)=sessions.join_next().await{match result{Ok(Ok(()))=>{},Ok(Err(error))=>{failure=Some(error);},Err(error)=>{failure=Some(error.to_string());}}}
    signal.abort();if let Some(error)=failure{Err(error)}else{Ok(())}
}
