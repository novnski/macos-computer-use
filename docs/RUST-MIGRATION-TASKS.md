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
| Build, release, checks, install, source accounting | mcu-dev and mcu-cli | Native app build exists. Port remaining developer command implementations and verify both success and refusal through their normal entry points. |
| VM, selection, evidence and cleanup | mcu-dev | Planner and some verifiers are native. Port the rest of the coordinator, host/guest setup and artifact lifecycle. |
| Ordinary E2Es | mcu-e2e and independent native fixtures, invoked by mcu-dev | 4/101 ordinary runners are native. The remaining 97 use Bun. See the port record below. |
| Evaluation, design and standalone tools | Assigned Rust evaluation/development runners | Port maintained paths, preserve offline/mock and data contracts, retire unused source only with caller evidence. |
| Legacy retirement | Component owners and mcu-dev packaging | At baseline 840 tracked .ts files, 3 .js files and legacy Swift worker sources remain. Preserve independent baselines in Git and verify retirement from a clean checkout. |
| Certificate-backed acceptance | mcu-cli and VM coordinator | Waiting for a suitable signing identity. At goal creation this Mac reported zero valid identities. Previous installed-worker preflight selected 101 suites and ran zero. Independent ports proceed. |
| Final review and evidence | Migration coordinator | Collect final commit/package hashes, per-obligation results, eligible local performance evidence, VM shutdown and clean Git readback. |

Each suite row inherits the native verification owner and the acceptance rule in the frozen suite inventory. The reference is the entire baseline implementation, including imported assertions and fixture effects. A catalog name or a successful process exit alone cannot close a behavior. Full-profile compatibility tools retain their contracts even when a dedicated fixture is parked outside the ordinary matrix. Explicit/parked/baseline suites retain their original classifications and approval requirements. Run focused tests during porting. Reserve the complete gate for retirement or a materially changed final candidate. Update this queue after each batch and report the count remaining.

## Verified runner ports

| Obligation | Normal guest command | Acceptance |
| --- | --- | --- |
| native-distribution | `./dist/mcu-dev verify-native --evidence artifacts/native-distribution/result.json` | Native at the fixed baseline. The final candidate must still pass. |
| rust-foundation | `./dist/mcu-dev e2e rust-foundation` | [Paired evidence](rust-migration/compact-1.0-foundation-evidence.json). The original and native runners matched all 26 private probe tool names and the complete tool result on the same binary. The native runner also passed on the new binary with Node, Bun, npm and tsc unavailable. Guest controls covered paging, a trailing tool, a missing tools capability and an invalid error envelope. |
| retained-contracts | `./dist/mcu-dev e2e retained-contracts [--only SUITE]` | [Eight paired guest comparisons](rust-migration/compact-1.0-retained-contracts-evidence.json). The full mapping and each selector match the original report, with missing, pending, mixed, invalid-selector and legacy-runtime outcomes preserved. This suite proves mapping integrity; the mapped production suites still require independent final results. |
| build-accounting | `./dist/mcu-dev e2e build-accounting` | [Paired guest evidence](rust-migration/compact-1.0-build-accounting-evidence.json). Both runners completed 20 real Git-backed storage samples during concurrent writes, recorded the same first failure on unavailable storage, and reported zero completed samples on timeout. The native writer confirmed 5,376 filesystem writes in the successful case. The build guard under test still uses Python. |

The original TypeScript and Python suite implementations remain available for retirement acceptance. For a change to the shared MCP transport, include the explicit native-interaction-loop consumer as well as the mcu-e2e crate checks.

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
