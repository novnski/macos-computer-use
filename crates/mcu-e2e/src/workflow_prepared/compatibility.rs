//! The compatibility path's Bun-absent boundary, on the native lane's public entry
//! `scripts/mcu-dev vm`. A custom package map keeps its package commands behind `bun run` and a
//! version 2 receipt binds the Bun and Node that prepared it, so with neither reachable each must
//! be refused with the coordinator's own sentence, before anything runs or is published.
use super::{Suite, fixture, read_json};
use anyhow::{Context, Result, ensure};
use serde_json::{Value, json};
use std::{collections::BTreeMap, env, fs, path::Path, process::Command};

/// The native lane's witnesses after the frozen sixteen, both refused.
pub(super) const CALLS: usize = 2;
const CUSTOM_NEEDS_BUN: &str =
    "bun is required to report the coordinator toolchain and to start the package checks";
const VERSION_2_NEEDS_BUN: &str = "This version 2 receipt binds the Bun and Node that prepared it, and Bun is not available to verify it; run vm prepare again";
const CUSTOM_PASSED: &str = "compatibility:custom-map-needs-bun";
const VERSION_2_PASSED: &str = "compatibility:version-2-receipt-needs-bun";

/// The report entry: each witness, its exact sentence and whether it held.
pub(super) fn report(controls: &BTreeMap<&'static str, u32>) -> Value {
    json!([
        {"witness": "custom package map", "args": ["prepare"], "refusal": CUSTOM_NEEDS_BUN,
         "passed": controls.contains_key(CUSTOM_PASSED)},
        {"witness": "version 2 receipt", "args": ["prepare", "--prepared", "version-2.receipt.json"],
         "refusal": VERSION_2_NEEDS_BUN, "passed": controls.contains_key(VERSION_2_PASSED)},
    ])
}

impl Suite {
    /// Both witnesses, after the frozen sixteen. Each must leave the prepared checkout as it was.
    pub(super) fn compatibility(&mut self, receipt: &Path) -> Result<()> {
        let lock = env::home_dir()
            .context("missing home directory")?
            .join("Library/Caches/mcu-vm/workflow.lock");
        let before = self.counters()?;
        let package = self.root.join("package.json");
        let standard = fs::read(&package)?;
        ensure!(
            standard == fixture::NATIVE_PACKAGE.as_bytes(),
            "the native checkout lost its standard package entries"
        );
        // The legacy lane's custom map. Bun is looked up before the lease and the session.
        fs::write(&package, fixture::PACKAGE)?;
        let refusal = self.sessionless(&["prepare"], Some(CUSTOM_NEEDS_BUN));
        fs::write(&package, &standard)?;
        refusal?;
        ensure!(
            !lock.try_exists()?,
            "the custom-map refusal left the workflow lease"
        );
        ensure!(
            self.counters()? == before,
            "the custom-map refusal started a package command"
        );
        let status = self.spawn(Command::new("git").args(["status", "--porcelain"]))?;
        ensure!(
            status.exit == 0 && status.stdout.is_empty(),
            "the checkout was not restored after the custom map: {}",
            status.output
        );
        self.unchanged(receipt)?;
        self.pass(CUSTOM_PASSED);

        // The prepared receipt as version 2: a tools digest in place of the typed tools. Only
        // Bun can recompute that digest. The source digest is checked first, so this also
        // proves the custom map above was fully restored.
        let mut legacy = read_json(receipt)?;
        let fields = legacy
            .as_object_mut()
            .context("the prepared receipt is not an object")?;
        fields
            .remove("tools")
            .context("the version 3 receipt binds no typed tools")?;
        fields.insert("version".into(), json!(2));
        fields.insert("toolsDigest".into(), json!("0".repeat(64)));
        let edited = self.root.join("version-2.receipt.json");
        fs::write(&edited, serde_json::to_vec(&legacy)?)?;
        let name = edited.to_string_lossy().into_owned();
        self.refused(
            &["prepare", "--prepared", &name],
            VERSION_2_NEEDS_BUN,
            receipt,
        )?;
        self.pass(VERSION_2_PASSED);
        Ok(())
    }
}
