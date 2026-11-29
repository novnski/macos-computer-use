# Rust distribution acceptance

Historical failure inventory from RM-062/RM-063, including the former browser distribution, follows.

- An installer overwrites another application's bundle or changes its designated requirement.
- A partial copy replaces a valid installation, or an interrupted update loses its rollback copy.
- Concurrent installers race; a busy worker is killed or two workers accept the same socket.
- An upgrade or rollback repeats a request whose delivery is uncertain.
- A packaged command launches Node/Bun/Swift, or discovers a sibling checkout at runtime.
- Client configuration loses unrelated servers, comments, environment or exact backup bytes.
- An invalid, foreign or symlinked target is silently overwritten; dry-run writes anything.
- Browser registration points into a transient build or replaces another host without consent.
- Doctor prompts for permission, treats missing evidence as a grant, or hides signature failures.
- A bound socket is mistaken for ready operator controls, or a diagnostic engine is accepted as a
  production app before its actual loaded-code identity and presentation evidence are checked.
- A scripts helper inherits the worker's grants or sends Apple Events to an undeclared target.
- Signing seals the outer bundle before nested executables; universal slices are incomplete.
- Uninstall removes user configuration/data or an unrelated executable named `mcu`.

The signed app contains five executables in `Contents/MacOS`: `macos-computer-use-worker`, `mcu`, `mcu-server`, `mcu-gateway` and `mcu-substitution-guard`. The AppleScript helper is signed separately in `Contents/Helpers/macOS Computer Use Scripts.app`. Bundled MCP skills live in `Contents/Resources/mcp/skills`. The worker bundle identifier remains `dev.novnski.macos-computer-use.worker`.

Build the signed app with `./scripts/mcu-dev app`. Use `--out APP` for a different destination. Current verification targets macOS 27 on Apple Silicon. The `native-distribution` VM suite exercises the packaged executables and writes a JSON receipt. The installation and upgrade suites separately cover client/skill configuration, native fixture actions, busy and idle update, restart, rollback and uninstall. Their results must identify the signed build under test.

The signer uses the same worker and Scripts designated requirements as the previous app.
The signed resource manifest inventories every component; the final worker SHA is recorded in
the external build receipt, since a signed binary cannot contain its own final signature hash.

`mcu install SOURCE.app`, `repair`, `rollback`, `restart` and `uninstall` use a private installer
lock and preserve one complete predecessor. Shutdown first reads the engine's UUID instance
identity, then requests `shutdown_if_idle` bound to that identity. A refusal changes no installed
bundle; no lifecycle operation queues or replays computer-use requests. A private recovery journal
repairs interrupted directory swaps on the next installer call. Client and skill setup
remain separate commands, with dry-run and exact backups. Uninstall preserves those user files.
The public MCP and raw JSON entrypoints (`mcu mcp`, `mcu gateway`, `mcu worker-stdio`,
`mcu worker-daemon SOCKET`) launch the normal signed app before connecting to its engine.
`mcu stop` uses the same idle-aware handshake. The cask stages the signed download and prints
the native `mcu install` command; Homebrew never copies over a running app itself. Removing the
cask removes the staged download; `mcu uninstall` removes the durable native installation.
`mcu setup` explicitly requests native setup in an already running app. Ordinary CLI startup
never opens setup or requests grants. `observe --window` returns the matching real AX subtree;
`--menu-bar` adds the native menu listing as `menuBar`, without inventing reusable AX authority.
Active doctor proves a Dock AX read and a guarded 2×2 SCK capture with no returned pixels;
passive doctor reports existing evidence and performs neither probe.
Before ordinary CLI work, lifecycle must report the installed signed executable's actual SHA,
its UUID instance, `ready: true`, `presentationReady: true`, and
`readinessMode: operator_presentation`. Unknown fields or mismatched identity fail closed.
Only the explicit guarded EngineHost VM mode accepts `readinessMode: engine_only` with ready
true and presentationReady false. Lifecycle shutdown bypasses ordinary-work readiness so an
outdated owner can still stop through its UUID-bound idle handshake. Restart waits for owner
process exit as well as socket closure before asking LaunchServices to launch again.
`mcu status` is an explicit read-only lifecycle inspection command: it never launches an app
and can identify an outdated or unready owner for a later UUID-bound `mcu stop`.
Cleanup callers use `mcu stop --expected-instance UUID --no-launch` to refuse a replacement owner;
an already absent owner is reported as `stopped: false` without starting any process.

The VM suites are `rust-distribution-installers` and `rust-distribution`. The latter requires
`MACOS_COMPUTER_USE_RUST_PREVIOUS_APP` or `dist/rust-previous.app`: another Rust app with a different
build ID and the same signing certificate. A same-build reinstall cannot prove upgrade/rollback.
`bun run build` prepares `dist/rust-previous.app`; see [upgrade inputs](#upgrade-inputs).
Both suites retain command transcripts and `result.json`; the native suite also saves the real
fixture PNG, dependency report, fixture state and permission-window observations.
For actual DMG installation acceptance, mount the candidate DMG in the VM and point
`MACOS_COMPUTER_USE_RUST_DISTRIBUTION_APP` at its signed app before running this suite. Packaging
verification alone is not native installation, upgrade or rollback acceptance.

The separate legacy release script, `bun scripts/release-rust.ts`, targets a universal DMG, npm package and cask. The current arm64 candidate uses the native app builder above.
It never publishes. Notarization requires explicit `--notarize`, a Developer ID Application
identity and `MACOS_COMPUTER_USE_NOTARY_PROFILE`. Development previews remain
`distributable: false`; a local certificate signature is not a notarization claim.
Local signed runtime acceptance does not require public notarization credentials. The release
receipt distinguishes local signed artifacts, VM acceptance performed separately, and the
stage-only Homebrew channel; it does not claim automated public Homebrew installation parity.

Private VM instances require `MACOS_COMPUTER_USE_PRIVATE_ENGINE=1`, both explicit VM/test-grant
guards, a verified hypervisor, and a real owner-only directory with a bounded custom engine
socket. In App mode, when `MACOS_COMPUTER_USE_SOCKET_PATH` is present the engine path must equal
it plus `.engine`. Default private launches use the normal signed AppKit app with LaunchServices `-n`;
`MACOS_COMPUTER_USE_PRIVATE_ENGINE_MODE=engine-host` explicitly chooses the headless host instead.
Headless mode also requires `MACOS_COMPUTER_USE_RUST_APP_PREVIEW=1` and accepts a standalone
private engine socket without a legacy worker socket.
Neither mode is a production default or an embedded-server fallback.

## Upgrade inputs

Failure inventory, written before implementation (W7, 2026-11-08):

- The ordinary build leaves the inputs out, so `rust-distribution`, `rust-distribution-upgrade` and
  `rust-distribution-package` always fail in a full VM run. This was the integrated run of
  2026-11-07.
- A stale predecessor is reused silently: another commit, a dirty source, another signer, or a
  damaged or half-written bundle.
- The predecessor has the candidate's build ID, so the "upgrade" re-signs identical source.
- The signed incomplete bundle lacks more than its one file or has an invalid signature, so its
  refusal could come from the signature check instead of the package inventory.
- Building the predecessor changes this checkout's source or leaves its worktree registered.
- Nothing binds a VM session to the predecessor bytes it actually ran.

`./scripts/mcu-dev build` prepares upgrade inputs after the candidate and support aliases.
It prepares two development-only bundles in `dist/`, which the ordinary source sync copies into the
guest:

| Input | Contents | Used by |
| --- | --- | --- |
| `dist/rust-previous.app` | The predecessor, built in a temporary detached worktree with this checkout's Cargo guard | `rust-distribution`, `rust-distribution-upgrade` |
| `dist/rust-signed-incomplete.app` | A copy of it without `SKILL.md`, re-signed with the same identity | `rust-distribution-package` |

**Which predecessor.** It stands in for the previous release, chosen by the first rule that applies:

1. The newest release tag (`v1.2`, `1.2.3`) reachable from `HEAD` that is not `HEAD` itself.
2. The merge-base of `HEAD` with `origin/main`, or with local `main` when there is no remote branch:
   the build this branch would replace once it merges.
3. On `main` itself the merge-base is `HEAD`, so `HEAD`'s first parent: the previous `main` build.
   This keeps the coordinator's full runs on merged `main` working.

No release is tagged yet, so today rule 2 picks `03d70475` for every W1–W10 branch. That build already
ships the package inventory (`resources[]`), which a fresh install requires, and every CLI command
the suite sends to the installed predecessor. A tag older than `resources[]` would make the fresh
install refuse; tag only builds that have it.

The merge-base depends on how recently the checkout fetched `origin/main`, and it moves when `main`
does. The receipt records the rule, ref and commit. A moved predecessor is rebuilt once per checkout:
8.4 minutes the first time on 2026-11-08, mostly waiting in the shared build queue. On `main` the
predecessor is `HEAD`'s first parent, so the first build after every merge rebuilds
`rust-previous.app` (accepted by the coordinator on 2026-11-08).
`./scripts/mcu-dev build-support --prepare-previous REF` selects a commit explicitly until the next build.

For a release that predates the Rust packager, use its original certificate-signed app and its `rust-build-*.json` package receipt. Run `./scripts/mcu-dev verify-predecessor-archive REF APP RECEIPT` to check the clean Git commit, build ID, signatures, declared resources and all recorded file hashes. Set `MCU_PREDECESSOR_ARCHIVE_RECEIPT` to that receipt and `MCU_PREDECESSOR_ARCHIVE_APP` to the archived app when preparing that revision. The builder requires the candidate's worker and helper signing requirements to match, copies the archive into private staging, and records the archive hashes. A different revision requires its own matching archive.

**Reuse.** The existing inputs are reused only when all of these hold; otherwise both are rebuilt:

- the predecessor's manifest names the selected commit, and the build is clean apart from a copied
  Cargo guard;
- both bundles pass `codesign --verify --deep --strict`;
- both carry the candidate's worker and Scripts designated requirements, which is the comparison
  `mcu install` makes;
- the predecessor has no package problems;
- the incomplete copy has exactly one problem, the missing `SKILL.md`, and the same manifest bytes.

**Skips.** Preparation is skipped and both inputs are removed in three cases: the candidate is an
explicitly selected commit with no diff, the candidate is ad-hoc signed (install refuses ad-hoc
code), or the predecessor came out with the candidate's build ID. The suites then fail with their own
message, which quotes the build receipt.

**Provenance.** `build/e2e-support-manifest.json` and `dist/rust-build-manifest.json` carry
`upgradeInputs`: the selection rule, ref and commit, whether the inputs were reused and why not, the
predecessor's build ID, CDHash, manifest digest and designated requirements, and the incomplete
copy's CDHash and expected problem. When inputs were prepared, `build-provenance.json` hashes every
file of both bundles, so `vm verify --prepared` refuses changed inputs. The suite checks that the
installed predecessor's build ID is the one in the receipt. The suite's own checks are unchanged:
`mcu install` compares designated requirements, and the upgrade must change both the executable
build ID and the source build ID.

## First-capture Screen Recording alert

The first capture by a newly installed app raises a macOS Screen Recording alert from
`com.apple.UserNotificationCenter` after the capture returns. Until it is answered the engine refuses
captures with `screen_recording_consent_required` and defers idle shutdown, so the suite's cleanup
uninstall also failed with `worker_busy`. That leftover alert made `cli` and `doctor` fail when they
ran later in the same session.

Failure inventory, written before implementation:

- The alert is left on screen, so later suites' capture checks fail.
- A control other than the alert's Allow is pressed (Open System Settings, Deny), or an alert that
  does not name this product is touched.
- The helper lacks Accessibility, so an unreadable screen reads as "no alert".
- The worker exits before the answer is recorded; macOS then discards it.
- A refused capture is retried as if it passed, or the next capture races the engine's own
  observation of the answer.
- The permission-window watch accepts any protected window, not only the answered alert.

`rust-distribution` answers the alert the way the user who started that capture would. After active
`doctor`, whose 2×2 probe is the build's first capture, `e2e/CaptureAlert.swift` waits up to 12 s for
a UserNotificationCenter alert with the exact macOS capture-consent sentence naming either
`macOS Computer Use Worker` or `.macos-computer-use-rollback`. It records every text and button title
and presses only the exact `Allow` button. The rollback alias comes from this suite's own
interrupted-install recovery scenario. The suite then waits until lifecycle status reports
`pendingCaptureConfirmation: false` before it captures. The helper refuses to run without
Accessibility rather than report "absent".

The same check runs after the in-place upgrade (same path and signer, different code), followed by
a screenshot. Each outcome is in `result.json` under `alerts`. The suite only records whether macOS
asks again; it does not assert it.

Observed on macOS 27.0 in session `2026-11-08T00-27-00-095Z`:

- The alert says "“macOS Computer Use Worker” is requesting to bypass the system private window
  picker and directly access your screen and audio." Its buttons are `Allow` and
  `Open System Settings`.
- It appeared 1.5 s after active doctor started and closed 0.2 s after Allow. Doctor itself
  reported `ok`: the probe's image came back before the alert.
- The in-place upgrade did not raise it again. The helper waited 12 s and the independent window
  watch saw no second window, so the answer survives a code change at the same path and signer.

The helper finds the notification agent through the on-screen window list as well as NSWorkspace.
NSWorkspace's process list changes only while the main run loop runs, so a polling tool would never
see an agent that launched after it started.

### Cross-suite notification lifetime

The full matrix `2026-11-08T15-04-43-335Z` identifies the contamination source. Distribution's
interrupted-install case renames the predecessor to `.macos-computer-use-rollback.app` before
restoring it. macOS subsequently names its capture-consent alert `.macos-computer-use-rollback`.
The old product-name substring matcher recorded that alert under `others`, reported `absent`, and
left it open. The independent prompt watch recorded PID 7290 with a layer-8 18×27 window at
15:25:52.914 UTC. Later `native-actions` refused its hover because that same protected owner covered
the target point. The dimensions alone did not identify a harmless window.

Before installation, a read-only AX notification snapshot must be empty. An existing notification
fails the suite with its text/buttons retained and without pressing it. Once this suite attempts a
capture, its exact known consent alerts may be answered. Cleanup runs even after an earlier
assertion fails, preserves the original failure and records any cleanup failure separately. A late
alert found only in cleanup still fails the suite. The permission-window watch remains strict and
must have started. Its only exception remains the expected alert answered during the triggering
capture's time span by the same notification-agent process.

These changes require fresh macOS 27 VM acceptance. Run `rust-distribution` followed by
`native-actions`, retain both `result.json` files and distribution's `prompt-watch.json`, and require
no unknown prompts, no remaining capture-consent alert, and a passing native hover. A later unknown
prompt must remain a failure rather than being dismissed or excluded by size.

## Install recovery coverage

`e2e/rust-distribution-recovery.ts` covers four install and repair paths from PR #3 (items 14, 18,
19 and 20 of [the CLI doctor page](rust-cli-doctor.md)) against the real installed worker. Each
failure is real:

| Path | How it is produced | Expected |
| --- | --- | --- |
| Failed destination rename | `chflags uchg` on the installed bundle: `rename` returns EPERM | Predecessor back in its slot, no journal, stage or retired copy, the same build installed, and the stopped worker restarted |
| Failed final rename | A dangling link at a second destination: a directory cannot replace a non-directory (ENOTDIR) | The moved predecessor slot is restored, the link is untouched, and the journal is removed |
| Foreign `~/.local/bin/mcu` | A regular file in its place | `unrelated_cli`; the swap completes, the worker restarts on the new build, and the file is untouched |
| `repair --restart` | The installed bundle | New worker process, same build, same bundle inode |
| Repair through a symlinked parent | `--destination` spelled through a linked directory | Repaired in place: no swap, no stop, rollback slot untouched |

Found while writing these cases: a failed rename restored the files but left the worker that the
install had stopped not running. A fully restored installation now restarts it, as a successful
install does; a partly restored one waits for `mcu repair`.
