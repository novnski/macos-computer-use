//! Deny-only legacy doctor scenario. Never simulates a grant or changes TCC.
pub fn simulated_missing_grants() -> bool {
    #[cfg(target_os = "macos")]
    {
        use std::os::unix::fs::MetadataExt;
        if std::env::var("MACOS_COMPUTER_USE_E2E_VM").as_deref() != Ok("1")
            || std::env::var("MACOS_COMPUTER_USE_E2E_SIMULATE_MISSING_GRANTS").as_deref() != Ok("1")
        {
            return false;
        }
        let Some(socket) =
            std::env::var_os("MACOS_COMPUTER_USE_ENGINE_SOCKET").map(std::path::PathBuf::from)
        else {
            return false;
        };
        if !socket.is_absolute() {
            return false;
        }
        let Some(parent) = socket.parent() else {
            return false;
        };
        let Ok(metadata) = std::fs::symlink_metadata(parent) else {
            return false;
        };
        if !metadata.is_dir()
            || metadata.uid() != unsafe { libc::geteuid() }
            || metadata.mode() & 0o077 != 0
        {
            return false;
        }
        let mut hypervisor = 0i32;
        let mut length = std::mem::size_of::<i32>();
        // SAFETY: bounded, read-only kernel value. Failure cannot enable simulation.
        unsafe {
            libc::sysctlbyname(
                c"kern.hv_vmm_present".as_ptr(),
                (&mut hypervisor as *mut i32).cast(),
                &mut length,
                std::ptr::null_mut(),
                0,
            ) == 0
                && hypervisor == 1
        }
    }
    #[cfg(not(target_os = "macos"))]
    {
        false
    }
}
