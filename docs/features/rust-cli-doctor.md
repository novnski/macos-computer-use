# `mcu` doctor, diagnostics and repair (RM-062)

## Failure inventory (written before implementation)

Verified through the real signed CLI in `mcu-macos-27` by `e2e/doctor.ts`, `e2e/cli.ts` and
`e2e/rust-cli-session-enrollment.ts`. Items marked "found" are defects read in the code on
2026-11-07 before any change.

Diagnostics artifact:

1. A manifest copies a doctor summary, error message or `detail` object and carries a home path,
   username, client config value, blocked-site entry or app name. Only fixed check IDs, statuses,
   label-shaped codes, booleans and numbers may leave; everything else is dropped by allowlist.
2. Telemetry labels, event names or raw records enter the artifact. Only the numeric
   `diagnostic_manifest` summary may; trace paths become list indexes.
3. Collecting diagnostics launches the worker, shows a prompt or captures the screen. It is always
   passive and no-launch, including when the caller passes neither flag.
4. An unreachable worker yields no artifact. A diagnostics report matters most in that state, so it
   still succeeds and records `unreachable`.
5. `--out` overwrites a file, follows a symlink or leaves it world-readable. It creates a new 0600
   file atomically and refuses an existing path.
6. Doctor's exit status changes the manifest's exit. Exit 0 means the manifest was produced; the
   health verdict is inside it.
7. An unbounded trace list or file makes the command slow or large. The telemetry limits apply.

Doctor:

8. Found: doctor says nothing about an interrupted install, so the only sign is a later failure.
   A pending recovery journal or a dangling CLI link is `warn` and names `mcu repair`.
9. Found: the client check reports that a config file exists, not that this server is registered.
10. A foreign `~/.local/bin/mcu`, a missing install or a development checkout is not degraded.
11. A new check makes a healthy fresh HOME degraded or changes exit 0/1/2.
12. Reading a client config for the check rewrites it or fails the report when it is corrupt.

Install, repair, rollback, uninstall:

13. Found: a crash during a first install (no destination, no rollback) makes `recover` verify a
    rollback that never existed, so every later install, repair and uninstall fails with `io_error`.
14. Found: a failed rename returns with the journal in place after removing the stage. The next run
    takes the "committed" branch and fails on a missing or older destination.
15. Found: a corrupt journal reports `invalid_json`, which names no recovery.
16. Found: `rollback` with no predecessor and `uninstall` with nothing installed report a raw
    `io_error`. They get `rollback_unavailable` and `not_installed`.
17. Found: a missing source reports a raw `io_error`. It gets `install_source_missing`.
18. Found: when the CLI link is foreign, install has already stopped the worker and swapped the
    bundle, and returns before restarting it. The worker restarts first, then the error is reported.
19. Found: `source == destination` compares a canonical path with a raw one, so a repair through a
    symlinked parent replaces the running bundle with itself.
20. Found: `repair --restart` on the installed bundle ignores `--restart`.
21. A foreign link is overwritten, or a refused repair changes anything but the swap it reports.
22. Recovery replays work. Nothing in these commands sends a tool request; only idle shutdown.
25. Found on 2026-11-08 (W7): a failed rename restored the files but left the worker the install had
    stopped not running. A fully restored installation now restarts it, as a successful install
    does. A partly restored one keeps the journal and waits for `mcu repair`.

Items 14 (both rename restores), 18, 19, 20 and 25 run end to end in `rust-distribution` and
`rust-distribution-upgrade` against a real installed worker; see
[install recovery coverage](rust-distribution.md#install-recovery-coverage). Items 13, 15, 16, 17 and
21 run in `cli-diagnostics`.

Baseline failures added on 2026-11-07, from run `2026-11-07T03-37-56-916Z`:

23. `doctor`: the active capture probe selected a display with an empty included window list, and
    ScreenCaptureKit returned -3811 on macOS 27, so a healthy Mac read as degraded. The probe now
    excludes every shareable window. It still captures no user-window pixels and keeps only the
    image's dimensions.
24. `rust-cli-session-enrollment`: the suite aimed the CLI at a socket path the lab no longer
    listens on, so the CLI correctly reported `worker_unreachable`. It now uses `lab.socket`. No
    assertion changed.

## Commands

```sh
mcu doctor [--passive] [--no-launch]
mcu diagnostics [--out FILE] [--trace FILE ...]
mcu repair [SOURCE.app] [--destination PATH] [--restart]
```

`mcu diagnostics` selects traces explicitly: each `--trace`, or else
`MACOS_COMPUTER_USE_TRACE_FILE` and its rotated siblings. It prints the manifest, or with `--out`
writes it and prints the path, size and SHA-256.

The manifest (`schemaVersion` 1) holds the product version, OS version, architecture, layout, build
IDs, doctor status with one row per check, installation state flags, client/skill/browser counts and
the numeric telemetry summary. It is meant to be attached to a bug report without review, so a new
field must be a boolean, a number or a label matching `[A-Za-z0-9._:-]`. A label can't hold a path.

`doctor --json` is a different thing: it stays on this Mac and includes paths and app rules. Don't
treat it as the shareable artifact.

Exit codes keep their meaning: 0 success, 1 error, 2 unreachable, 3 outcome unknown, 64 usage.

## Recovery rules

The journal names one stage and one retired path, both inside the destination's parent. An install
that has not committed (stage present, or no destination) restores the predecessor when there is
one and removes the stage. A committed install keeps the destination and removes the retired copy.
A journal that can't be read refuses with `install_recovery_required` and changes nothing.
