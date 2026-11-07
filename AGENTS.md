# macOS Computer Use MCP

Independent macOS computer-use server. Never depend on Codex, ChatGPT, Luna,
their binaries, private sockets, credentials, or JavaScript packages at runtime.
Research artifacts stay outside the distributable implementation.

Use Bun, TypeScript, the official MCP SDK, and a Swift worker. Prefer public macOS APIs;
isolate any undocumented behavior with provenance and explicit runtime/E2E coverage.
Run `bun run build`, `bun run check`, and `bun run e2e` after changes.
Use end-to-end tests against the included native fixture; do not add unit tests.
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
   Read [Rust cache policy](docs/features/rust-build-cache.md). Use `python3 scripts/cargo.py
   check --locked -p <changed-crate>` in the edit loop, `bun run build:rust` for workspace
   builds and `bun run check:rust` for lint. They queue across linked worktrees and prefer installed `huacnlee/cargo`, sharing
   its SSD-backed compiler store while preserving checkout binary paths. Never bypass the guard, share a mutable
   target, run `mbx setup/adopt/clean`, or delete another worker's outputs. Inspect
   `bun run build:status`; the fork collects automatically. `bun run build:gc`
   only collects the project action store when explicitly using legacy mbx.
2. Run `bun run vm run 27 vm-workflow native <touched-suites...>`. This runs host checks,
   Rust lint, eval typecheck and the build BEFORE boot, then refreshes the existing guest,
   verifies permissions, runs the selected E2Es and stops it, retaining a session report.
   No suite arguments selects the full ordinary matrix; use it for final release validation,
   not after each small edit.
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
