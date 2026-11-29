# Bounded VM artifact retention

New runs export `artifacts.json` instead of a loose `artifacts/` tree. It records every
artifact path, file digest, mode, modification time and symlink target. File bytes live
once per OS output root in `_artifact-objects/<prefix>/<sha256>.blob`; repeated fixtures,
screenshots, logs and reports reuse identical objects. No exported app bundle is directly
discoverable as an installed host application. Keep manifests **and their shared object
store** together when moving evidence. Existing legacy exports are untouched.

The object store has an **8 GiB** allocation budget per OS; each invocation accepts at
most **2 GiB** of logical artifacts and 100,000 entries. The optional environment variables
`MCU_ARTIFACT_STORE_MAX_BYTES` and `MCU_ARTIFACT_RUN_MAX_BYTES` may lower these limits.
Managed result metadata has a separate **2 GiB per OS** ceiling and **256 MiB per run**
ceiling, including manifests, suite logs and runner helpers. Lower these with
`MCU_ARTIFACT_METADATA_MAX_BYTES` and `MCU_ARTIFACT_RUN_METADATA_MAX_BYTES`. Capacity is
checked before boot, after export and during host verification. While a suite runs,
the host samples its output directory every five seconds and stops the suite on an
oversized log, a loose `.app` directory or redirected output. This is an admission and
monitoring guard, not a filesystem quota; brief overshoot between samples is possible.
New runs carry `artifact-format.json` from creation, so failed/incomplete runs count too.
Earlier CAS runs and the `approve-`/`check-` helper directories also count. Legacy loose
artifact trees remain preserved outside these new budgets and need explicit cleanup.
There is no age-based deletion: unique and failed evidence never expires automatically.
At capacity export fails visibly, the session fails, and `.vm-export-pending` prevents the
next invocation from clearing the guest artifacts. Export failures also flush the retained guest
filesystem before shutdown. Review/export the retained evidence
before resuming; never remove that marker to bypass a failed export. The shared `sessions/`
root, including build/check logs, has a separate **2 GiB** ceiling across all OS versions
(`MCU_ARTIFACT_SESSION_MAX_BYTES` can lower it). It is checked before creating a session
and after each step; active step logs are sampled every two seconds. A failed guard stops
the owned step and still attempts guest shutdown. Stop/recovery remain available at capacity.
Session reports are retained and not automatically expired. A failed/crashed
export can leave unreferenced objects charged to the same cap. Inspect a stale
`_artifact-export.lock` only after verifying no export is active.

Export alone **does not clear** the pending marker. The host independently verifies every
manifest object hash, validates paths and quotas, and rejects loose app bundles. It writes
`artifacts-verified.json` bound to the exact manifest hash. Only then does the guest validate
that receipt and the objects again, clear the marker and flush its filesystems. A changed
manifest, corrupt/missing object or failed verification keeps the next fresh blocked. The
pending marker is also flushed before suites begin. Cold-boot verification covers both
creation/removal durability; a successful shell exit alone cannot authorize cleanup.

Restore publishes the completed tree into a new destination. If another restore wins the same destination, its files are preserved and the competing command fails.

To reconstruct a run inside the prepared guest, with its shared output mounted:

```sh
MACOS_COMPUTER_USE_E2E_VM=1 ./dist/mcu-dev artifacts restore \
  '/Volumes/My Shared Files/out/<stamp>/artifacts.json' /private/tmp/restored-evidence
```

Restore requires a new destination, verifies every content hash before writing, and refuses
path traversal and escaping symlinks before creating any path. Export and host verification
retain symlink target strings as inert metadata without following them, including absolute
and escaping links deliberately left by negative fixtures. Such snapshots can be inspected
and safely acknowledged; full restore refuses them until their link policy is explicitly reviewed.
Manifest version 2 additionally records named-pipe (FIFO) and Unix socket nodes as path/mode/mtime metadata.
Export never opens or drains their live streams. Guest restore recreates an empty FIFO with
`mkfifo`, or an inactive socket inode with the native socket API. No listener,
process state or in-flight stream bytes are restored. Choose a short restore destination for
Unix sockets; macOS limits their absolute path to 103 bytes. Version 1
manifests remain readable; file-only exports continue to use version 1. Other special nodes
still fail closed, preserving the pending evidence rather than silently skipping it.

These are evidence snapshots, not application backups: extended attributes, ACLs, ownership
and resource forks are not transported. Never restore fixtures on the host. To rescue an
unexported invocation, use `./dist/mcu-dev artifacts export "$HOME/macos-computer-use/artifacts" <new-shared-run>`
with the same guest-only environment. Then, on the host, run
`./scripts/mcu-dev artifacts verify <host-run-directory>`. Finally, in the guest, run
`./dist/mcu-dev artifacts acknowledge "$HOME/macos-computer-use/artifacts" <shared-run>/artifacts.json` with the
same guest-only environment. Never acknowledge an unverified snapshot. Normal VM session
commands perform all three steps automatically. A read-only capacity check is available as
`./scripts/mcu-dev artifacts preflight <host-out-root>`. `./dist/mcu-dev artifacts guest-api` is read-only too:
it prints one fixed line when the driver exports and acknowledges by itself, and an older driver
answers with its usage. Archive evidence explicitly if a
budget is full; no test command expires old results to make room.

The `mcu-artifacts` crate also exposes per-run metadata and session-directory totals through `./scripts/mcu-dev artifacts metadata RUN` and `./scripts/mcu-dev artifacts session-preflight SESSIONS`. Use `./scripts/mcu-dev plan --crate mcu-artifacts` for its focused guest checks.

The existing Spotlight Search Privacy exclusion for
`/Volumes/iulianT7/mcu-vm/mcu-macos-27/out` must remain in place for legacy outputs.
Do not change host Spotlight settings as part of testing or artifact cleanup.

## Rescuing an interrupted session

A session killed before its export leaves `.vm-export-pending` in the guest, and every later
session refuses with "Unexported artifacts retained". On 2026-11-07 the `t10` session hit this:
`marks-electron` printed its failed summary at 13:09:59Z and never exited, the host was killed at
about 13:54Z, and no export ran. `perception-fingerprint`, named in PR #8, never started.

### Failure contract (written before implementation)

Rescue:

1. Another workflow owner is live: refuse immediately, before any guest or VM command.
2. A stale lease from a dead owner: refuse and point to `bun run vm recover`. Never steal it.
3. The VM is already running, so a crashed owner's suites may still be writing: refuse, and never
   stop a guest this command did not start.
4. Export fails, capacity is exceeded, host verification fails or an object is corrupt: keep the
   marker. Only a host-verified manifest, validated again in the guest, may clear it.
5. Nothing is pending: export nothing, change nothing, and say so.
6. Never reuse an export directory, sync source or tools, refresh the build or delete artifacts.
7. Always stop the VM it booted, on success, failure or interruption, and always write a session
   report with the marker state before and after.

Suite runs:

1. A suite that hangs, including one that printed its summary and did not exit, must not stop the
   run before the export.
2. A timeout ends the suite's whole process group, not just its shell, so nothing leaks into the
   next suite.
3. A timed-out suite is reported as failed: exit 124 and a final failed summary line, whatever it
   printed before.
4. The limit leaves room for legitimate suites, and the suite's own exit code passes through.

### Command

```sh
bun run vm status            # confirm no live owner and that the VM is stopped
bun run vm rescue-artifacts 27
```

It takes the workflow lease, boots the existing guest headless with only the exchange share,
exports `~/macos-computer-use/artifacts` to a new `out/rescue-<stamp>`, verifies it on the host,
acknowledges it in the guest, confirms the marker is gone and stops the VM. It runs the guest's
existing tools and does not sync or rebuild anything. Its report is in
`~/Library/Caches/mcu-vm/sessions/<stamp>/result.json`, with `rescue.json` beside it. If the
lease is stale, inspect the logged PID and run `bun run vm recover` first. The manual procedure
above remains the fallback.

### Per-suite timeout

The guest runs ordinary commands under `./dist/mcu-dev suite-timeout` in a separate process group. The two marks suites have a foreground supervisor that restores their window state. Both use the native deadline policy of 20 minutes for ordinary suites and 3 hours for explicit lanes.
`MCU_VM_SUITE_TIMEOUT_SECONDS` overrides both, up to 4 hours. A timeout ends the group, appends a
failed summary line to the suite's log, records exit 124 in `exits.txt`, and the run continues to
the next suite and the export.
