# Compact 1.0 Rust migration tracker

This is the status tracker for the migration starting at `c65e63eed0bfa68a1fee27ec283e65c6a197c31e`. The target is Apple Silicon macOS 27 and the existing `mcu-macos-27` guest. The [scope inventory](rust-migration/compact-1.0-scope.json) and [ordered suite inventory](rust-migration/compact-1.0-suites.json) are frozen inputs. Source paths in those inventories refer to that Git revision, including scripts, command flags, fixture data and assertions.

| Gate | State | Completion evidence |
| --- | --- | --- |
| 1. Scope | Frozen | 16 default/core and 39 full tools with schema digests, CLI/gateway/operator/data owners, 63 package commands, maintained evaluation operations and 101 ordered ordinary suites. |
| 2. Product | Open | Clean arm64 build, signed bundle inventory, process/dependency inspection and live supported contracts on the final candidate. |
| 3. Development | Open | A clean checkout builds, checks, packages, orchestrates the VM, runs the E2Es and maintained evaluations with the JS toolchain unavailable. First-party JS/TS sources reach zero. Named native interop and independent fixture exceptions have real callers and proof. |
| 4. Acceptance | Open | Pre-retirement evidence before removing live paths. On one final signed commit and package, all 101 baseline obligations, required host/local performance checks, install/upgrade/rollback, permission/data preservation, direct MCP and gateway pass with receipts. |
| 5. Close | Open | Zero remaining in-scope items, reproducible acceptance index, independent GPT-6.2 Astra xhigh review of the final SHA, clean worktree and stopped guest. |

## Work queue

| Item | Native owner | State and next proof |
| --- | --- | --- |
| Public product and stored formats | Owners in the scope inventory | Implementations already ship in six native executables. Rerun the frozen catalogs, app effects, cancellation/refusals and compatibility checks on the final candidate. |
| Build, release, checks, install, source accounting | mcu-dev and mcu-cli | The full build and Git pre-commit hook run without JS tools. Source checks, eval typechecking and formatting run through Rust using the installed native compilers for remaining TypeScript and Swift inputs. Support prepares eight executables. Certificate-backed generation of a fresh upgrade pair awaits its signer. Cargo builds, the Git hook and storage checks run under the standalone Rust guard. |
| VM, selection, evidence and cleanup | mcu-dev | The planner and v2 preparation receipt capture, sealing, reuse and latest-result publication are native. The outer coordinator and guest artifact workflow still use Bun. The host check and eval stages now invoke the Rust driver. |
| Ordinary E2Es | mcu-e2e and independent native fixtures, invoked by mcu-dev | 7/101 ordinary runners are native. The remaining 94 use Bun. See the port record below. |
| Evaluation, design and standalone tools | Assigned Rust evaluation/development runners | Port maintained paths, preserve offline/mock and data contracts, retire unused source only with caller evidence. |
| Legacy retirement | Component owners and mcu-dev packaging | 833 tracked TypeScript files and 3 JavaScript files remain, down from 843 combined at baseline. Legacy Swift worker sources remain. Preserve independent baselines in Git and verify retirement from a clean checkout. |
| Certificate-backed acceptance | mcu-cli and VM coordinator | Waiting for a suitable signing identity. At goal creation this Mac reported zero valid identities. Previous installed-worker preflight selected 101 suites and ran zero. Independent ports proceed. |
| Final review and evidence | Migration coordinator | Collect final commit/package hashes, per-obligation results, eligible local performance evidence, VM shutdown and clean Git readback. |

Each suite row inherits the native verification owner and the acceptance rule in the frozen suite inventory. The reference is the entire baseline implementation, including imported assertions and fixture effects. A catalog name or a successful process exit alone cannot close a behavior. Full-profile compatibility tools retain their contracts even when a dedicated fixture is parked outside the ordinary matrix. Explicit/parked/baseline suites retain their original classifications and approval requirements. Run focused tests during porting. Reserve the complete gate for retirement or a materially changed final candidate. Update this queue after each batch and report the count remaining.

## Verified developer commands

| Baseline command | Native entry point | Evidence |
| --- | --- | --- |
| `check:staged-size` and Git pre-commit | `./scripts/mcu-dev check-staged-size` | [Paired results and baseline source hash](rust-migration/compact-1.0-staged-size-evidence.json). Both native entry points matched the frozen checker across 14 Git index cases. With 100 staged files Git process starts fell from 202 to 3. The hook compiles independently of workspace manifests and emits no output on success. The former developer-only TypeScript entry has no remaining caller. Its source is preserved at the fixed baseline. |
| Product stage of `build` | `./scripts/mcu-dev build` | [Build and cancellation evidence](rust-migration/compact-1.0-product-build-evidence.json). The existing host preparation gate ran through the Rust driver. Both implementations matched independent readback of all 14 signed files and six arm64 Mach-O executables. At this intermediate commit, a clean checkout completed the product phase and stopped at fixture staging. The full-build result follows. Cancellation released the guarded compiler. A concurrently replaced, separately signed bundle was refused. Historical build inputs retain their original producer until their verification workflow migrates. |
| Full `build` and predecessor selection | `./scripts/mcu-dev build` and `./scripts/mcu-dev build-support [--prepare-previous REF]` | [Clean build, archive and guest evidence](rust-migration/compact-1.0-support-build-evidence.json). Both manifests and all eight product hashes matched the original support runner. A fresh checkout built the app and fixtures with Node, Bun, npm and tsc unavailable. The macOS 27 private distribution suite verified 15 transferred inputs and passed. A certificate-signed historical app and its 22 recorded files passed offline archive verification. Installed upgrade and rollback remain open. |
| Cargo build, status, GC, formatting and Clippy | `./scripts/mcu-cargo` | [Paired host and guest evidence](rust-migration/compact-1.0-native-cargo-evidence.json). A clean checkout built the full workspace, app and eight support executables with Python, Node, Bun and npm unavailable. In the macOS 27 guest, both guards matched all 31 explicit cache-suite command exits and 12 behavioral checks, including cancellation and a killed parent retaining the build lock through its compiler. The ordinary accounting suite passed 20 concurrent samples per guard. |
| VM preparation receipts | `./scripts/mcu-dev preparation` via `bun run vm prepare [--prepared RECEIPT]` | [Cross-version evidence](rust-migration/compact-1.0-preparation-evidence.json). All four session files matched the frozen coordinator in bytes and permissions. Each implementation reused the other's v2 receipt. The real coordinator passed the original 16-call guest suite, including refusal of changed inputs and outputs, and preserved the fixture's original permissions under two umasks. After retirement, the private native-distribution suite reused a fresh receipt, passed and stopped the guest. Node/Bun version and dependency identities remain part of the v2 receipt contract. |
| Full and source checks, formatting and eval typechecking | `./scripts/mcu-dev check`, `check-source`, `format`, `check-eval` and `setup-preview --check` | [Host and guest comparison](rust-migration/compact-1.0-host-checks-evidence.json). Ten host comparisons cover real compiler errors, generated drift, catalog refusal and repeatable formatting. Both guest implementations passed the original 16 preparation calls and 73 setup-preview checks. The archived UI preview and the host typecheck share one list of eleven Swift sources. The remaining TypeScript inputs still require their installed native compiler. |

## Verified runner ports

| Obligation | Normal guest command | Acceptance |
| --- | --- | --- |
| native-distribution | `./dist/mcu-dev verify-native --evidence artifacts/native-distribution/result.json` | Native at the fixed baseline. The final candidate must still pass. |
| rust-foundation | `./dist/mcu-dev e2e rust-foundation` | [Paired evidence](rust-migration/compact-1.0-foundation-evidence.json). The original and native runners matched all 26 private probe tool names and the complete tool result on the same binary. The native runner also passed on the new binary with Node, Bun, npm and tsc unavailable. Guest controls covered paging, a trailing tool, a missing tools capability and an invalid error envelope. |
| retained-contracts | `./dist/mcu-dev e2e retained-contracts [--only SUITE]` | [Eight paired guest comparisons](rust-migration/compact-1.0-retained-contracts-evidence.json). The full mapping and each selector match the original report, with missing, pending, mixed, invalid-selector and legacy-runtime outcomes preserved. This suite proves mapping integrity; the mapped production suites still require independent final results. |
| build-accounting | `./dist/mcu-dev e2e build-accounting` | [Paired guest evidence](rust-migration/compact-1.0-build-accounting-evidence.json). Both runners completed 20 real Git-backed storage samples during concurrent writes, recorded the same first failure on unavailable storage, and reported zero completed samples on timeout. The native writer confirmed 5,376 filesystem writes in the successful case. The guard was Python at this checkpoint. The native guard passed the same ordinary suite and its explicit cache suite in the later build evidence. |
| rust-press | `./dist/mcu-dev e2e rust-press` | [Press evidence](rust-migration/compact-1.0-ax-probes-evidence.json). Independent fixture and traces verified a serial chain, single-use refusal, expiry, a concurrent winner, and immediate and delayed panels. |
| rust-actions | `./dist/mcu-dev e2e rust-actions` | [Action evidence](rust-migration/compact-1.0-ax-probes-evidence.json). The fixture recorded exactly one increment and one decrement. Stale input had no effect. |
| rust-read-budget | `./dist/mcu-dev e2e rust-read-budget` | [Traversal evidence](rust-migration/compact-1.0-ax-probes-evidence.json). The frozen cyclic, slow, partially unresponsive and stopped-app cases passed with their original time bounds and focus checks. |

The original TypeScript and Python suite implementations remain available at the frozen Git revision for retirement acceptance. For a change to the shared MCP transport, include the explicit native-interaction-loop consumer as well as the mcu-e2e crate checks. After removing the three AX runners, that consumer passed all 21 public MCP trials on the retired-source commit. Its receipts are in the AX evidence file.

## Reconciliation of older work

The [previous tracker](https://github.com/novnski/macos-computer-use/blob/c65e63eed0bfa68a1fee27ec283e65c6a197c31e/docs/RUST-MIGRATION-TASKS.md), [completion ledger](rust-migration/completed-tasks.md), [continuation ledger](rust-migration/completed-tasks-2.md) and [November 9 checkpoint](rust-migration/remaining-2026-11-09.md) retain the historical counts and evidence. Their 91 completed IDs include prototypes and superseded release work. The 20 historical pending IDs map as follows.

| Historical pending IDs | Current disposition |
| --- | --- |
| RM-012, RM-014, RM-080, RM-081 | Native gateway, operator binary, server catalog and launch defaults exist. Gates 2 and 4 own verification of the retained public surface and final installed default. |
| RM-025, RM-025B, RM-040, RM-044, RM-045 | Retained capture, input, system and perception behavior maps to product and suite obligations. Preserve existing production flags. Parked features and out-of-scope hardware do not become new release requirements. |
| RM-050 | JS evaluation, JS reset and JXA are retired. The historical Chromium extension and scripting paths from RM-051–053 stay retired. Ordinary native Chromium input coverage remains in scope. |
| RM-060, RM-061, RM-062, RM-063 | Gate 4 owns operator UI, setup/permissions, doctor, install, repair, upgrade and rollback. Agent Desk moves remain release-excluded; its guard/exclusion assertions stay in scope. |
| RM-072, RM-083 | Exact-candidate host, ordinary and local performance gates. The baseline release thresholds remain pinned. |
| RM-082 | Gate 3 owns migration and deletion with replacement evidence. The frozen pre-cutover baseline stays independently reproducible. |
| RM-084, RM-085 | Port the maintained evaluation/trace/ledger workflow. Paid campaigns, notarization and publication are separate release work. |
| RM-090 | Retain preparation reuse, bounded input waiting and the gateway session backend and their checks. The JS subtask stays retired. |

Use the [architecture verification scorecard](architecture/verification.md) for prior implementation evidence. Only final-candidate receipts can close final acceptance.
