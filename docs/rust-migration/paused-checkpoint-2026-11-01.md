# Paused Rust integration checkpoint — 2026-11-01

Consolidation update: saved work is now reconciled on main. See the [main consolidation checkpoint](main-consolidation-2026-11-01.md) for source preservation and verification limits. Branch/worktree locations below describe the earlier checkpoint.

Work is paused at the user's explicit request. Do not resume implementation, integration,
builds, VMs or benchmarks until the user asks. This checkpoint preserves unfinished work;
it is not a release or migration-completion claim.

## Saved state

The integrated checkout is `/Volumes/iulianT7/macos-computer-use`, branch
`codex/rust-workflow-consolidation`. Its parent before this checkpoint is
`c6241d2094e893a2f24e7541f2c03a0b003e0d6f`. This commit also saves the latest verified Rust lint/type-size
adjustments and two focused TypeScript formatting corrections.

Every worker's current source is committed on its existing branch. The exact heads and
worktrees are in [the branch snapshot](paused-branches-2026-11-01.json). Preserve those
branches, existing dependency symlinks, backup branches and safety stashes. Worker heads
include WIP and dependencies already cherry-picked into the integration branch; do not
blindly merge or replay the entire branch histories. No commits were pushed.

## Accepted release scope

- Rust product runtime, preserving documented and exercised JavaScript APIs; arbitrary
  native Node addons are excluded.
- Local signed release; public notarization is excluded.
- VM display coverage; physical mixed-density/rotated-display acceptance is excluded.
- One shared native app plus one MCP process per direct client, reporting both counts.
- At most $25 aggregate for paid benchmark families and retries. Paid spend remains $0.
  A read-only model-list credential preflight succeeded; no secret is in these commits.

## Verification and evidence

Both release architecture builds succeeded. The signed universal app, support products,
source checks, Rust formatting/strict Clippy, eval typecheck and catalog budgets passed for
VM candidate `151d1298`. The first focused macOS 27 run then failed all five suites overall:
protocol, permissions, CLI, doctor and rust-app. CLI passed 29/36 individual checks;
permissions passed 16 checks before failing. VM readiness, grants and actual capture passed.
No failed suite is recorded as accepted.

The immutable, host-verified artifact set is:
`/Volumes/iulianT7/mcu-vm/mcu-macos-27/out/2026-10-31T23-17-54-455Z/summary.json`.
Its source/preparation/run receipts are under
`/Volumes/iulianT7/mcu-vm/sessions/2026-10-31T23-15-57-613Z/`.
Verified JSON inspection copies are in `/Volumes/iulianT7/mcu-vm/first-production-inspection/`.

Subsequent integration includes protocol image-format/result-link fixes, runtime and server
24 KiB output budgeting, native capabilities/permission metadata, CLI pure validation and
human output, native doctor evidence, signed-bundle probe selection, session ownership and
cleanup dependencies, window metadata, and recording/perception cleanup changes.
These later changes have not received a fresh VM acceptance run.

The latest integrated Rust formatting/strict Clippy pass is
`/Volumes/iulianT7/mcu-vm/finish-wave11-rust2.log`; eval typecheck also passed.
The latest full source check stopped on two formatting errors, which were corrected using
focused Biome checks during checkpointing; the full chain was not rerun after the pause.
Worker WIP commits may require further integration and compilation.

The frozen pre-cutover baseline (signed Swift app, dist, dependencies and byte receipt) is
`/Volumes/iulianT7/mcu-vm/frozen-pre-rust-release-20261101/`. Preserve it and the historical
results. Native-bundle source attribution limitations are explicit in its manifest.

All four project VMs were stopped. No host installation, host UI test, release publication,
paid benchmark or legacy-source retirement was performed.

## Unfinished work when paused

- Integrate and verify the browser guardian/recovery helper, deferred action polling,
  reconnect semantics, transfers harness and remaining browser contract mappings.
- Integrate and verify signed recovery-helper attestation and owner-death E2Es; helper
  tamper/pre-dispatch recovery coverage remains incomplete.
- Integrate and validate foreground-auto, keyboard selection, structurally pinned scroll,
  modifier-only holds and real Chrome/LibreOffice/GTK behavior. Chromium background drag
  remains guarded until actual effect/focus/pointer evidence exists.
- Integrate and validate marks fusion/AX quality, no-image behavior, modal/popup layers,
  OCR/recording/policy-cache acceptance, and diagnose the real CaptureProbe failure using
  safe error details and the independent VM oracle. Stored grants do not prove capture.
- Integrate and verify the native UI/health dispatcher cohort, then finish timeline controls,
  thumbnails, previews, cursor/presence details and the dedicated operator UI E2E.
- Complete and run release-performance preparation, same-VM baseline comparisons and actual
  incremental product-build measurements with the approved process-count scope.
- Rerun focused failures, then the full immutable ordinary matrix and sequential supported
  macOS compatibility gates. Verify installation/rollback and package the local signed release.
- Only after proven replacement coverage, execute the exact legacy-retirement inventory in
  `/tmp/mcu-retirement-ae5061f5.md`, `.json` and `.tsv`; retain dev clients/oracles and evidence.
  Rebuild and verify the resulting source. Paid Rust benchmarks follow production acceptance
  under the single aggregate cap and durable spend ledger.

The machine-local integration ledger at `/Volumes/iulianT7/mcu-vm/finish-checkpoint.json`
contains detailed commit mappings and log pointers. Consult the committed worker heads and
current owning source before continuing; old build/VM passes never certify later edits.
