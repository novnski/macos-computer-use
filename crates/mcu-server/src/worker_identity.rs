use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{io::Read, sync::OnceLock};

pub(super) fn process_start() -> Option<u64> {
    process_start_of(std::process::id() as i32)
}

/// Start time in microseconds of the process that `pid` names now, as engine health reports it.
pub(super) fn process_start_of(pid: i32) -> Option<u64> {
    #[cfg(target_os = "macos")]
    {
        let mut info = std::mem::MaybeUninit::<libc::proc_bsdinfo>::zeroed();
        let size = std::mem::size_of::<libc::proc_bsdinfo>() as i32;
        // The public kernel process query binds this timestamp to the actual current PID.
        if unsafe {
            libc::proc_pidinfo(
                pid,
                libc::PROC_PIDTBSDINFO,
                0,
                info.as_mut_ptr().cast(),
                size,
            )
        } != size
        {
            return None;
        }
        let info = unsafe { info.assume_init() };
        Some(
            info.pbi_start_tvsec
                .saturating_mul(1_000_000)
                .saturating_add(info.pbi_start_tvusec),
        )
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = pid;
        None
    }
}

pub(super) fn identity() -> Result<Value, String> {
    static IDENTITY: OnceLock<Result<Value, String>> = OnceLock::new();
    IDENTITY.get_or_init(||{
        let path=std::env::current_exe().map_err(|error|error.to_string())?;
        let mut file=std::fs::File::open(&path).map_err(|error|error.to_string())?;
        let mut hash=Sha256::new();let mut buffer=[0_u8;65536];
        loop{let size=file.read(&mut buffer).map_err(|error|error.to_string())?;if size==0{break;}hash.update(&buffer[..size]);}
        let start=process_start().ok_or("worker process start identity unavailable")?;
        Ok(json!({"runtime":"rust","transport":"worker-json","serverPid":std::process::id(),"serverProcessStart":start,"serverBuildId":format!("{:x}",hash.finalize()),"serverExecutable":path}))
    }).clone()
}
