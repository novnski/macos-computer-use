# Rust distribution acceptance

Failure inventory recorded before implementation (RM-062/RM-063):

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

The Rust candidate is staged separately from the current default. Its executable layout is
`Contents/MacOS/{macos-computer-use-worker,mcu,mcu-server,mcu-gateway,mcu-browser-host,
mcu-substitution-guard}` and `Contents/Resources/mcp/{extension,skills}`. The worker bundle
identifier remains `dev.novnski.macos-computer-use.worker`. Scripts stay in their own nested
application, with their existing separate identifier and Automation description.

The VM acceptance artifact must record the candidate's signature, binary dependencies, installed
build identity, doctor reports, client/skill/browser create/update/unchanged/refusal cases, a real
native-host hello, direct fixture commands, refused busy upgrade, successful idle upgrade,
restart, rollback and uninstall. Capture exact command lines and exit codes; no permission
prompts or installations run on the host. Build and VM gates are run by the integration owner.

Build a candidate with `bun scripts/build-rust-app.ts`; pass `--out` to select the eventual
default app location. `MACOS_COMPUTER_USE_UNIVERSAL=1` builds both supported architectures.
The signer uses the same worker and Scripts designated requirements as the previous app.
The signed resource manifest inventories every component; the final worker SHA is recorded in
the external build receipt, since a signed binary cannot contain its own final signature hash.

`mcu install SOURCE.app`, `repair`, `rollback`, `restart` and `uninstall` use a private installer
lock and preserve one complete predecessor. Shutdown first reads the engine's UUID instance
identity, then requests `shutdown_if_idle` bound to that identity. A refusal changes no installed
bundle; no lifecycle operation queues or replays computer-use requests. A private recovery journal
repairs interrupted directory swaps on the next installer call. Client, skill and browser setup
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
Both suites retain command transcripts and `result.json`; the native suite also saves the real
fixture PNG, dependency report, fixture state and permission-window observations.
For actual DMG installation acceptance, mount the candidate DMG in the VM and point
`MACOS_COMPUTER_USE_RUST_DISTRIBUTION_APP` at its signed app before running this suite. Packaging
verification alone is not native installation, upgrade or rollback acceptance.

`bun scripts/release-rust.ts` prepares the universal DMG, native npm package and Node-free cask.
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
