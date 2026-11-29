//! Public CLI flows that need no worker: the client and skill installers.
//!
//! The windowed `interface` suite is not here. Each of its cases reads through a worker that
//! starts only with test grants, so it keeps its original entry.
mod cli;
mod installers;

use anyhow::Result;
use std::path::Path;

/// The `rust-distribution-installers` suite against the bundle under `root/build`, or the bundle
/// that `MACOS_COMPUTER_USE_RUST_DISTRIBUTION_APP` names.
pub fn run_installers(root: &Path) -> Result<()> {
    installers::run(root)
}
