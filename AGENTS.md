# macOS Computer Use MCP

## From a feature request to a verified change

The requester supplies the desired outcome and any product constraints. The agent owns
code discovery, implementation, verification and recovery from routine failures.
Ask the requester when a product decision changes the outcome or an action needs
their authorization. Routine choices of files, crates and suites belong to the agent.
In a fresh clone, enable the [tracked commit hook](.githooks/README.md) with
`git config --local core.hooksPath .githooks`. Run `./scripts/mcu-dev check-staged-size`
on the staged changes before committing.

1. Identify the observable behavior that must change and the failure that would prove
   it is wrong. Find the public entry point and the nearest E2E that exercises it.
   If coverage is missing, add a repeatable case with independent readback.
   Inspect the working tree before editing so other work survives.
2. Follow the operation to its owner. Start with the table below, then follow the actual
   call across process boundaries when necessary. Use the project's guarded crate
   check during editing.
3. Plan coverage with `./scripts/mcu-dev plan`. Read its JSON `coverage`, `suites`,
   `changed` and `reasons`. For a known feature, pass `--crate <name>` or
   `--suite <name>`. Explicit selection overrides other working-tree changes.
   [The suite registry](scripts/vm-suites.json) supplies the supported crate mappings,
   suite names and prerequisites. For a shared change, inspect the automatic plan
   and include affected consumers.
4. Run `bun run vm verify` with the chosen selectors. Repeat `--suite` to batch related
   work in one guest boot. The gate runs host checks and builds before guest execution.
   For multiple runs against identical inputs, `bun run vm prepare` prints a receipt
   accepted by `verify --prepared <path>`. A preparation receipt proves host preparation
   only. Use `verify --all` for the ordinary release matrix.
5. Read the `result.json` path printed by **this invocation**. Check the exit status,
   `outcome`, `source.digest`, executed `suites`, and the receipt for the behavior
   under test. For UI actions, verify the fixture's state after the action. On failure,
   read the failing step's log, fix or isolate the cause, and rerun the affected scope.
   Report the observed result, its evidence path and any scope still blocked.

| Behavior in the request | Start in |
| --- | --- |
| Observe, capture, native input, permissions, target and session authority | `crates/mcu-engine` |
| MCP dispatch, public results and publication | `crates/mcu-server` |
| Input schema and profile selection | `crates/mcu-tool-schema` |
| Image decoding and bounds | `crates/mcu-image` |
| Menu-bar app, settings and operator controls | `crates/mcu-app` |
| CLI commands, diagnosis, installation and rollback | `crates/mcu-cli` |
| Reconnecting clients and session routing | `crates/mcu-gateway` |
| Shared wire framing and deadlines | `crates/mcu-protocol` |
| AppleScript helper | `crates/mcu-scripts` |
| Text substitution guard | `crates/mcu-substitution-guard` |
| Trace output | `crates/mcu-telemetry` |
| Product packaging, plan selection and native distribution verification | `crates/mcu-dev` |

## Product boundaries

Independent macOS computer-use server. Never depend on Codex, ChatGPT, Luna,
their binaries, private sockets, credentials, or JavaScript packages at runtime.
Research artifacts stay outside the distributable implementation.

Implement new product, build, and test-runner behavior in Rust. Use a native macOS
API or C/C++ library when the feature calls for it. Give cohesive features their own
crate when they can compile independently. Keep dependencies pointing from the app
toward feature crates. The distributed app contains native executables and resources. Keep script engines,
JXA, browser extensions and Node-backed runtime fallbacks out of it. Browser windows use native macOS APIs. Use `./scripts/mcu-dev app` for the product build.
Prefer public macOS APIs and cover undocumented behavior with provenance and E2Es.
The VM verification gate owns the build and E2E sequence. Use end-to-end tests
against the included native fixture; do not add unit tests.
UI verification requires Accessibility permission; report blocked verification honestly.
Do not replay actions after uncertain results. Observe again before deciding what to do.
Do not push, publish, or change another repository without authorization.

## Build, test and benchmark workflow (2026-11-06)

Read [the reusable VM guide](docs/features/reusable-vm.md) before any VM operation.
The user narrowed development to one macOS version to reach a stable build sooner: macOS 27
is the ONLY target and `mcu-macos-27` is the ONLY VM, for E2E tests and benchmarks alike.
Never per suite, branch, feature, reviewer, gate or benchmark family. Do not build for, test
on or benchmark other macOS versions until the user asks; that work is deferred, and the
14, 15 and 26 VMs were retired. No golden/granted/spare images or UTM bases/episode clones.
Never clone/pull/create a VM during routine testing or recovery.

1. Finish the coding session and its source/static checks first. Use Bun/TypeScript, Swift
   and the existing Rust workspace/build tools. No unit tests; use the native fixture E2Es.
   Read [Rust cache policy](docs/features/rust-build-cache.md). Use `./scripts/mcu-cargo
   check --locked -p <changed-crate>` in the edit loop, `bun run build:rust` for workspace
   builds and `bun run check:rust` for lint. They queue across linked worktrees and prefer installed `huacnlee/cargo`, sharing
   its SSD-backed compiler store while preserving checkout binary paths. Never bypass the guard, share a mutable
   target, run `mbx setup/adopt/clean`, or delete another worker's outputs. Inspect
   `bun run build:status`; the fork collects automatically. `bun run build:gc`
   only collects the project action store when explicitly using legacy mbx.
2. Use the selected verification gate above. Native GUI suites refresh the existing
   guest and verify its grants. Selecting `native-distribution` alone verifies the
   packaged binaries in a private guest directory. Both paths stop the VM and retain
   a session report.
3. `bun run vm refresh 27` reinstalls an existing build in place and verifies grants.
   Guest grants are automatic because SIP is off in this guest. Never change host permissions,
   security or VPN settings.
4. Benchmarks run only when requested, with an explicit cost cap. All three families share
   `mcu-macos-27` and run sequentially. Use `bun run vm bench 27 --suite macarena
   --max-usd 5 --approved` (or macosworld-port/osworld-port). Restore the file baseline,
   reinstall the build, verify readiness and stop after the run. Never create another lab.
5. `bun run vm status` inventories guests; `bun run vm stop 27` stops the target.
   A busy workflow fails immediately. After a crashed owner, stop its guest with Tart,
   observe its processes, then `bun run vm recover`. Do not replay uncertain UI actions.

The Guest Agent/SSH rescue is already prepared for macOS 27. If the agent fails, run
`bun scripts/vm-rescue.ts repair 27`, then the normal session gate.
It restores verified tool files over localhost SSH and cold-starts the SAME disk; no disk-unlock
password, golden image or replacement VM. See the guide before updating the per-version backups.
Source sync is incremental/checksummed over the Guest Agent. Boot guards reject extra project
VMs, VM allocation above 250 GiB, or less than 50 GiB free on the VM volume.

Use versioned scripts in this repository. The older local ops gate/lab-round/merge scripts,
the two-VM parallel gate and continuous benchmark loop are retired. Do not revive their
instructions from historical reports. No automatic reviewer/fixer sessions or delegation.
Do not merge, push, publish or alter another repository without user authorization.

Never run E2E suites, a benchmark, a fixture, `install:local`, a UI permission prompt or
an app activation on the host. Never type a password in a VM or ask the user to approve
one. Every Chrome launch needs `--use-mock-keychain --password-store=basic`. Keep the
user's VPN on; benchmark networking uses gvproxy. Never start UTM. Leave the VM stopped
when done. In zsh use `/usr/bin/log`, since the builtin shadows it. Large guest uploads
travel through stdin, not SSH command arguments. Preserve unrelated work and result artifacts.
