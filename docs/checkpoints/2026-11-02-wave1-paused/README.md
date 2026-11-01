# Paused Wave 1 checkpoint — 2 November 2026

The user explicitly paused all coding, requested consolidation and push to main, removal of task branches/worktrees and task temporary files, and archival of the coordinating chats. This is a work-in-progress checkpoint, **not release acceptance**. Wave 2 has not started.

## What is preserved

The repository source contains the integrated Wave 1 work and the reviewed fixes applied before the pause. All remaining source proposals, failure inventories and handoffs from the task's temporary workspace are preserved in `proposals-and-handoffs.tar.gz` (1664 files; SHA-256 `074e417c60af840d3901c62d05f0583e6c23300d66959c46471f8e71e5d57dfb`). Its internal MANIFEST.json records source paths, sizes and hashes. These files include superseded alternatives and incomplete, unapplied drafts; do not bulk-apply them. They are research/checkpoint material and are not part of the distributable implementation. Temporary logs, raw runtime receipts and images were excluded from this source archive; authoritative VM evidence remains in the durable stores below.

## Verification and open work

- Run 5: 16/44 suites passed. Native actions: 120/126 checks. Receipt: `/Users/iulian/Library/Caches/mcu-vm/sessions/2026-11-01T22-24-05-752Z/result.json`.
- Run 6: seven diagnostic suites completed; only vm-workflow passed as a suite. Native actions improved to 123/126: hover popup text, sheet capture and JS successor handling remain open. Receipt: `/Users/iulian/Library/Caches/mcu-vm/sessions/2026-11-01T23-02-01-390Z/result.json`.
- Run 6 source checks, strict Rust lint, build/catalog checks and 14 changed native fixture compile checks passed. Its exported artifacts were verified. All four existing VMs were stopped afterward.
- The inventory census harness used an overlong private socket path; the checkpoint includes the short-path repair, not yet guest-verified. An independent prohibited Workspace entry returned EPERM, but the same-process cause remains unconfirmed.
- Both pointer/key lease results report hardware_generation_changed. All/type-0 counters advanced alongside worker-sourced null events; causation is not established. Do not relax or rebase the hardware guard from correlation.
- Exact-window tooltip SCK/OCR succeeded in the fixture probe. Production remains AX-only; the opt-in OCR implementation is an unfinished proposal.
- Temporary fixture-gated capture and pairing diagnostics remain in source. Remove or deliberately graduate them before distribution.
- Publication/failed-cell authority fixes remain incomplete and unapplied: atomic paired publication, exact alias disposition, per-cell provenance/fencing, system-authority cleanup, reset/cancellation ordering and concurrent recovery need integration and real E2E verification. Earlier sequential-ACK drafts have blocking review findings.

## Durable evidence

Run 5 export: `/Volumes/iulianT7/mcu-vm/mcu-macos-27/out/2026-11-01T22-25-44-578Z/`.
Run 6 export: `/Volumes/iulianT7/mcu-vm/mcu-macos-27/out/2026-11-01T23-08-44-131Z/`.
Each artifacts.json references SHA-verified blobs in its relative `../_artifact-objects` store. Existing `artifacts/simplicity-wave1-20261101/` contains earlier integration reports; their active-runner wording is historical.

Resume from this main checkpoint, not a deleted branch or temporary directory. Re-read project instructions, this status and the archive handoffs. Keep one owner/build/VM lane, no host UI tests, and preserve failed evidence. No benchmark or release acceptance is claimed.
