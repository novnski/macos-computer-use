//! Who owns a log: a queued shutdown, a draining writer, a live owner, a protected rotation
//! destination, and every unsafe path the writer must refuse without touching it.
use super::{
    LONG, Probe, SENTINEL, private_file,
    process::succeed,
    trace::{Receipt, count, events, text},
};
use crate::ax_app::checked;
use anyhow::{Context, Result, ensure};
use serde_json::Value;
use std::{
    fs,
    os::unix::fs::{PermissionsExt, symlink},
    path::{Path, PathBuf},
    process::Command,
};

pub(super) struct Owned {
    pub pending_shutdown: Value,
    /// Relative to the private directory.
    pub draining_owner_file: String,
    pub broad_file: PathBuf,
    pub fifo_file: PathBuf,
}

pub(super) fn check(probe: &Probe, normal_file: &Path) -> Result<Owned> {
    let directory = probe.directory.clone();
    let at = |name: &str| directory.join(name);
    // Keep the writer blocked while Shutdown is already queued, then emit behind it. This gives
    // a deterministic accounting check in addition to the concurrent-producer stress above.
    let mut pending = probe.hold(&at("pending-shutdown.jsonl"), "shutdown-pending")?;
    pending.release_stderr();
    pending.stop()?;
    let output = pending.output()?;
    // The report keeps the probe's last line whole, as the original did; the typed read of the
    // same line is what gets checked.
    let pending_record: Value =
        serde_json::from_str(output.trim().rsplit('\n').next().unwrap_or("{}"))
            .context("shutdown-pending result")?;
    let pending_result: Receipt =
        serde_json::from_value(pending_record.clone()).context("shutdown-pending result")?;
    let pending_emitted = pending_result
        .emitted_events
        .context("shutdown-pending reported no count")?;
    ensure!(
        count(&pending_result.stats, "droppedEvents")?
            + count(&pending_result.stats, "writtenEvents")?
            == pending_emitted,
        "events emitted behind a queued shutdown are not all accounted for"
    );
    let draining_file = at("draining-owner.jsonl");
    let mut draining = probe.hold(&draining_file, "owner-lifetime")?;
    let draining_owner = draining.file.clone();
    let kept = draining_owner != draining_file.to_string_lossy();
    draining.stop()?;
    ensure!(
        kept,
        "dropping a handle cannot release a writer's ownership while it is draining"
    );
    let shared_file = at("shared.jsonl");
    let mut owner = probe.hold(&shared_file, "hold")?;
    let shared = (|| -> Result<()> {
        let concurrent = probe.finish("normal", &shared_file)?;
        ensure!(
            concurrent.file.as_deref() != Some(owner.file.as_str()),
            "a second writer shared the owner's file"
        );
        let names: Vec<_> = events(&shared_file)?
            .into_iter()
            .map(|event| event.event)
            .collect();
        ensure!(
            names
                == [
                    Some("process_start".to_owned()),
                    Some("holder_ready".to_owned())
                ],
            "the owner's file holds other records: {names:?}"
        );
        Ok(())
    })();
    owner.stop()?;
    shared?;

    // A different live writer explicitly owns the proposed rotation destination.
    let protected_file = at("protected.jsonl");
    let mut victim = probe.hold(&at("protected.jsonl.1"), "hold")?;
    let protected = (|| -> Result<()> {
        let victim_file = Path::new(&victim.file);
        let before = fs::read(victim_file)?;
        let done = succeed(probe.command(&protected_file).arg("rotate"), Some(LONG))?;
        let failed: Receipt = serde_json::from_str(&done.stdout)?;
        ensure!(
            failed.flushed == Some(false) && count(&failed.stats, "writerErrors")? > 0,
            "rotation onto a live writer's file was not reported as a writer error"
        );
        ensure!(
            fs::read(victim_file)? == before,
            "the live writer's file was changed"
        );
        ensure!(
            fs::metadata(&protected_file)?.len() <= 4096,
            "the unrotated file grew past its limit"
        );
        Ok(())
    })();
    victim.stop()?;
    protected?;

    for suffix in ["", ".owner", ".terminal.jsonl", ".terminal.jsonl.owner"] {
        let target = at(&format!("unsafe-{}.jsonl", suffix.len()));
        let untouched = at(&format!("untouched-{}", suffix.len()));
        private_file(&untouched, SENTINEL.as_bytes())?;
        symlink(
            &untouched,
            at(&format!("unsafe-{}.jsonl{suffix}", suffix.len())),
        )?;
        probe.refuses(&target, "a symlinked log path")?;
        ensure!(
            text(&untouched)? == SENTINEL,
            "a symlink target was written"
        );
    }
    let broad_file = at("broad.jsonl");
    fs::write(&broad_file, SENTINEL)?;
    fs::set_permissions(&broad_file, fs::Permissions::from_mode(0o644))?;
    probe.refuses(&broad_file, "a group-readable log")?;
    ensure!(
        text(&broad_file)? == SENTINEL,
        "a group-readable log was written"
    );
    let hardlink_file = at("hardlink.jsonl");
    fs::hard_link(normal_file, &hardlink_file)?;
    probe.refuses(&hardlink_file, "a hard-linked log")?;
    // Remove only the fixture-created link so the original trace can be summarized below.
    fs::remove_file(&hardlink_file)?;
    let fifo_file = at("fifo.jsonl");
    checked(Command::new("/usr/bin/mkfifo").arg(&fifo_file))?;
    probe.refuses(&fifo_file, "a FIFO as the log")?;
    Ok(Owned {
        pending_shutdown: pending_record,
        draining_owner_file: probe.private_name(Path::new(&draining_owner)),
        broad_file,
        fifo_file,
    })
}
