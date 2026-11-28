//! Explicit VM-only private app instances. Production launches continue to reuse one app owner.
use crate::EngineError;
use std::{
    env, fs,
    os::unix::fs::{FileTypeExt, MetadataExt},
    path::PathBuf,
};

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum PrivateEngineMode {
    App,
    EngineHost,
}
#[derive(Clone, Debug)]
pub struct PrivateEngineConfiguration {
    pub mode: PrivateEngineMode,
    pub socket: PathBuf,
}

/// True only in the verified private VM. Diagnostics behind this gate report IDs, counts, codes
/// and geometry deltas, never titles, values or text.
pub(crate) fn private_vm_diagnostics() -> bool {
    std::env::var("MACOS_COMPUTER_USE_E2E_VM").as_deref() == Ok("1")
        && crate::private_engine_configuration()
            .ok()
            .flatten()
            .is_some()
}

pub fn private_engine_configuration() -> Result<Option<PrivateEngineConfiguration>, EngineError> {
    let enabled = env::var("MACOS_COMPUTER_USE_PRIVATE_ENGINE").as_deref() == Ok("1");
    if !enabled {
        if env::var_os("MACOS_COMPUTER_USE_PRIVATE_ENGINE_MODE").is_some() {
            return Err(invalid(
                "Private engine mode requires the explicit private engine guard",
            ));
        }
        return Ok(None);
    }
    if env::var("MACOS_COMPUTER_USE_E2E_VM").as_deref() != Ok("1")
        || env::var("MACOS_COMPUTER_USE_E2E_TEST_GRANTS").as_deref() != Ok("1")
        || !virtualized()
    {
        return Err(invalid(
            "Private engine instances require the explicit VM test guards and a real hypervisor",
        ));
    }
    let mode = match env::var("MACOS_COMPUTER_USE_PRIVATE_ENGINE_MODE").as_deref() {
        Err(env::VarError::NotPresent) | Ok("app") => PrivateEngineMode::App,
        Ok("engine-host") => PrivateEngineMode::EngineHost,
        _ => return Err(invalid("Private engine mode must be app or engine-host")),
    };
    if mode == PrivateEngineMode::EngineHost
        && env::var("MACOS_COMPUTER_USE_RUST_APP_PREVIEW").as_deref() != Ok("1")
    {
        return Err(invalid(
            "Headless private engines require the explicit preview guard",
        ));
    }
    let socket = env::var_os("MACOS_COMPUTER_USE_ENGINE_SOCKET")
        .map(PathBuf::from)
        .ok_or_else(|| invalid("Private engine instances require an explicit engine socket"))?;
    if !socket.is_absolute()
        || socket == crate::default_engine_socket()
        || socket.as_os_str().as_encoded_bytes().len() > 100
    {
        return Err(invalid(
            "Private engine socket must be a bounded absolute custom path",
        ));
    }
    if let Some(raw) =
        env::var_os("MACOS_COMPUTER_USE_SOCKET_PATH").filter(|_| mode == PrivateEngineMode::App)
    {
        let raw = PathBuf::from(raw);
        let mut expected = raw.as_os_str().to_os_string();
        expected.push(".engine");
        if !raw.is_absolute() || socket != expected {
            return Err(invalid(
                "Private worker engine socket must derive from its explicit worker socket",
            ));
        }
    }
    let parent = socket
        .parent()
        .ok_or_else(|| invalid("Private engine socket has no parent"))?;
    let metadata = fs::symlink_metadata(parent)
        .map_err(|_| invalid("Private engine socket directory is missing"))?;
    let uid = unsafe { libc::geteuid() };
    if !metadata.is_dir() || metadata.uid() != uid || metadata.mode() & 0o777 != 0o700 {
        return Err(invalid(
            "Private engine socket directory must be real, owned and private (0700)",
        ));
    }
    match fs::symlink_metadata(&socket) {
        Ok(metadata)
            if !metadata.file_type().is_socket()
                || metadata.uid() != uid
                || metadata.mode() & 0o777 != 0o600 =>
        {
            return Err(invalid(
                "Existing private engine endpoint must be an owned 0600 socket",
            ));
        }
        Err(error) if error.kind() != std::io::ErrorKind::NotFound => {
            return Err(invalid("Cannot inspect private engine endpoint"));
        }
        _ => {}
    }
    Ok(Some(PrivateEngineConfiguration { mode, socket }))
}
fn invalid(message: &str) -> EngineError {
    EngineError::InvalidInput(message.into())
}
#[cfg(target_os = "macos")]
fn virtualized() -> bool {
    let mut value = 0_i32;
    let mut size = std::mem::size_of::<i32>();
    // SAFETY: fixed sysctl name and valid writable integer/size; this is a read-only host query.
    unsafe {
        libc::sysctlbyname(
            c"kern.hv_vmm_present".as_ptr(),
            (&raw mut value).cast(),
            &raw mut size,
            std::ptr::null_mut(),
            0,
        ) == 0
            && size == std::mem::size_of::<i32>()
            && value == 1
    }
}
#[cfg(not(target_os = "macos"))]
fn virtualized() -> bool {
    false
}
