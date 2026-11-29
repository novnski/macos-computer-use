//! Public `vm recover`: clear the cross-worktree lease after its owner crashed. It needs no
//! lease, guest or privilege and never changes a VM. The inventory is the only command it
//! starts, and only once no live owner is recorded.
use super::vm_storage;
use anyhow::{Context, Result, bail, ensure};
use serde_json::Value;
use std::{
    env, fs,
    io::{self, Read},
    os::unix::fs::{MetadataExt, OpenOptionsExt},
    path::Path,
};

const RECORD_LIMIT: u64 = 1 << 20;

#[derive(PartialEq)]
enum Lease {
    Absent,
    /// The lock exists without a record naming a process: a job is starting or the record is
    /// damaged. Neither may be removed unseen.
    Unreadable,
    Owned {
        directory: (u64, u64),
        record: Vec<u8>,
        pid: i32,
    },
}

fn inspect(lock: &Path) -> Result<Lease> {
    let directory = match fs::symlink_metadata(lock) {
        Ok(meta) if meta.is_dir() => (meta.dev(), meta.ino()),
        Ok(_) => return Ok(Lease::Unreadable),
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(Lease::Absent),
        Err(error) => return Err(error).context("inspecting the VM workflow lease"),
    };
    // Never follow a link or wait on a pipe placed where the record belongs.
    let Ok(file) = fs::OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(lock.join("owner.json"))
    else {
        return Ok(Lease::Unreadable);
    };
    let mut record = Vec::new();
    let regular = file
        .metadata()
        .is_ok_and(|meta| meta.is_file() && meta.len() <= RECORD_LIMIT);
    if !regular
        || file
            .take(RECORD_LIMIT + 1)
            .read_to_end(&mut record)
            .is_err()
    {
        return Ok(Lease::Unreadable);
    }
    let pid = serde_json::from_slice::<Value>(&record)
        .ok()
        .and_then(|owner| owner["pid"].as_i64())
        .and_then(|pid| i32::try_from(pid).ok());
    Ok(match pid {
        Some(pid) => Lease::Owned {
            directory,
            record,
            pid,
        },
        None => Lease::Unreadable,
    })
}

pub(super) fn run() -> Result<()> {
    let lock = env::home_dir()
        .context("missing home directory")?
        .join("Library/Caches/mcu-vm/workflow.lock");
    let held = inspect(&lock)?;
    match &held {
        Lease::Absent => {}
        Lease::Unreadable => bail!(
            "Workflow owner is initializing or unreadable; inspect owner.json before recovering"
        ),
        // A process this user cannot signal belongs to someone else: the owner itself is gone.
        Lease::Owned { pid, .. } => ensure!(
            unsafe { libc::kill(*pid, 0) } != 0,
            "Owner PID {pid} is alive"
        ),
    }
    let inventory = vm_storage::inventory().context("the workflow lease was left in place")?;
    ensure!(
        !inventory.iter().any(|row| row["State"] == "running"),
        "Stop running VMs before recovering a crashed workflow"
    );
    if held != Lease::Absent {
        // Reading the inventory can take seconds. Remove only the lease that was inspected.
        ensure!(
            inspect(&lock)? == held,
            "VM workflow ownership changed during recovery; inspect it and run vm recover again"
        );
        match fs::remove_dir_all(&lock) {
            Err(error) if error.kind() != io::ErrorKind::NotFound => {
                return Err(error).context("removing the stale VM workflow lease");
            }
            _ => {}
        }
    }
    println!("No live owner/VM; stale workflow lease removed.");
    Ok(())
}
