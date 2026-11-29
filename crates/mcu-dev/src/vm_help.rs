//! Help text and first-argument classification of the `vm` developer entry, as frozen in
//! `scripts/vm.ts` at c65e63ee. Subcommands that exist only natively (`check-storage`,
//! `check-target`, `suite-map`) are not part of that contract and must be matched before this.
use anyhow::{Result, anyhow};

/// Printed for `help`, `--help` and a missing action; also the error for an unknown action.
pub(crate) const HELP: &str = r#"bun run vm status                    # readiness, owned storage, latest result
bun run vm prepare [--prepared path]  # host checks/build or validate prior preparation
bun run vm verify [--plan] [--base COMMIT] [--all] [--suite name] [--crate name] [--os version] [--prepared path]
bun run vm maintain --plan [--worktree path]
bun run vm maintain --retire path --approved-sha256 digest
bun run vm status|check|recover
bun run vm run 27 [suite...]           # check/build, refresh, E2E, stop
bun run vm refresh 27                  # reinstall existing build, verify grants, stop
bun run vm bench 27 --suite macarena [--suite osworld-port] --max-usd 5 --approved [--prepared path] [--plan]
bun run vm baseline 27                 # ONE verified app/settings baseline, never a VM copy
bun run vm stop 27
bun run vm rescue-artifacts 27         # export/verify/acknowledge an interrupted session's evidence, stop
macOS 27 is the only VM. No routine command creates, copies or downloads a VM. See docs/features/reusable-vm.md."#;

/// Who owns a `vm` invocation, decided by its first argument alone.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Entry {
    Help,
    Status,
    Maintain,
    Recover,
    RescueArtifacts,
    /// Plans its suites, then continues as `run`.
    Verify,
    /// `run`, `refresh`, `stop`, `check`, `prepare`, `bench` or `baseline` on the managed VM.
    Session,
    Unknown,
}

/// Only an absent action defaults to help; an empty or unlisted one is unknown.
pub(crate) fn classify(args: &[String]) -> Entry {
    match args.first().map(String::as_str) {
        None | Some("help" | "--help") => Entry::Help,
        Some("status") => Entry::Status,
        Some("maintain") => Entry::Maintain,
        Some("recover") => Entry::Recover,
        Some("rescue-artifacts") => Entry::RescueArtifacts,
        Some("verify") => Entry::Verify,
        Some("run" | "refresh" | "stop" | "check" | "prepare" | "bench" | "baseline") => {
            Entry::Session
        }
        Some(_) => Entry::Unknown,
    }
}

/// Handles help and unknown actions, ignoring any further arguments as the frozen entry did.
/// Returns `None` when the action belongs to another owner.
pub(crate) fn run(args: &[String]) -> Option<Result<()>> {
    match classify(args) {
        Entry::Help => {
            println!("{HELP}");
            Some(Ok(()))
        }
        Entry::Unknown => Some(Err(anyhow!(HELP))),
        _ => None,
    }
}
