# Integration checkpoint, 2026-11-07

Moved from the [task tracker](../RUST-MIGRATION-TASKS.md), which keeps the current state and the
integrated run that followed these merges.

**Landed on 2026-11-07.** Nine task PRs merged into `main` at `03d70475`.

| PR | Task | Result |
| --- | --- | --- |
| #1 | Publication authority | Atomic paired publication, exact revocation, per-cell provenance, system revoke, reset order and fenced recovery. See the [contract](../features/rust-publication-authority.md). |
| #2 | Blocked sites and workflow isolation | New `rust-blocked-sites` suite. Redirects to a blocked host are refused before the request is sent. The `rust-saved-workflows` isolation check now runs on the shared engine host. RM-052 is complete. |
| #3 | CLI | `mcu doctor`, the safe diagnostics manifest, and install and repair recovery ([doc](../features/rust-cli-doctor.md)). |
| #4 | Operator UI | Production status menu and the `rust-operator-ui` suite. The agent-desk gate is still open. |
| #5 | Packaging (C5) | One build manifest covers every shipped file. Build, release and `mcu install` refuse a mismatched package. Upgrade and rollback are proven without active capture. |
| #6 | Benchmarks | A shared spend ledger enforces the $25 total across runs; it is not yet initialized. Xcode task `3c1ab04a` is excluded pending confirmation. |
| #7 | Browser API (RM-053) | Documented gaps closed: getForUrl, snapshots, dom_cua, handles, redirects, emulation and injected content. |
| #8 | OCR and marks | Refusal, quality and text contracts ported to the Rust engine. |
| #9 | Waits | Wait result contract ported. `waits` passed 26/31 on its branch. |
