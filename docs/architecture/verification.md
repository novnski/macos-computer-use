# Verification of the governance branch

The [first checkpoint](verification.json) and [ownership verification](ownership-verification.json) record source commits, fixture receipts, suite exit codes and SHA-256 digests. Each comparison used a private development build or the official host/VM gate on macOS 27 arm64. Paid model benchmarks were outside this run.

| Boundary | Verified outcome |
| --- | --- |
| Cargo and Rust sources | Twelve workspace packages, zero package cycles. The original 497 source files formed eleven explicit named-module groups with cycles. At `c642ea1d`, 500 files formed three. At `dc1e3aea`, 502 files formed two groups of three. The later policy split at `77ef82a7` leaves two groups containing five modules across 503 mapped files. Rustc-accepted source layouts, macro arguments, aliases, recursive includes and negative graph cases were checked. |
| Preference restoration helper | 121 to 24 resolved packages, 19 to 3 directly linked Mach-O libraries. Its 26-case guest suite passed before and after extraction. |
| Operator storage | Exact ordered reset of 22 values. Clean, legacy and nested settings were exercised on both implementations against real CFPreferences and filesystem storage. Legacy history aliases, opaque plist data and unknown JSON keys survived. |
| Published tools and packaging | Default, core and full catalogs remained byte-identical. Independent checks cover all 39 full and 16 core tools. The old and new packagers produced the same six executable paths/roles and the same 14-file inventory. Code signing and native distribution verification passed. |
| Selection and dev tooling | 165 complete planner/error comparisons matched. Both selectors returned the same 101 ordinary suite names in the same order. The real guest planner checked invalid registries, aliases and isolated crate coverage. |
| User-visible behavior | The public production suite, app-owned IPC checks it exercises, blocker window IDs, foreign distraction classifications, gateway routing, capture/display fixtures, drag/key/scroll/pointer cleanup, saved workflows, publication fencing and private perception passed in the applicable sessions. The six-case foreign-popup fixture independently verified classifications, protected owner handling and absence of field-value reads. |
| Capture artifacts | Ordered inline and file-backed action, batch/final and zoom bytes matched the independently recorded digests. The complete followthrough suite subsequently passed, including display source bindings, storage bounds, concurrent reservation and cleanup. |

## Limits that matter

- At `c642ea1d`, the official native-distribution guest verified the actual installer returned `signature_adhoc` and left its temporary destination absent. The installed-worker preflight checked that same staged bundle even with a certificate-signed host override. The full matrix selected 101 ordinary suites and stopped before guest startup, with zero executed. An earlier regression attempt stopped during guest grant preparation. Certificate-backed installed-worker acceptance remains open.
- The full UI, healthy doctor and installation/repair suites did not pass in the private ad-hoc environment. Separate checks confirmed actual setting controls and persistence. They do not certify all UI and installation behavior.
- Menus and workflows both reached the admission confirmation failure on control and candidate. The engine did return a typed busy response. The later fresh connection was refused. Passive listener telemetry did not record a terminal listener error. This is an open verification issue.
- The two remaining groups and their required behavioral evidence are in the [cycle map](module-cycles.md).

## Ownership verification at `dc1e3aea`

The native distribution passed with the exact staged bundle in the macOS 27 guest. The same-head installed-worker preflight selected 101 ordinary suites and executed zero. Its ad-hoc signature cannot use the existing certificate-bound permissions. A superseded run at `c2b620e3` passed the individual guest phase but its overall receipt was invalidated when the worktree changed. It is retained as a failed attempt.

The [paired fixture index](ownership-verification.json) identifies each tested binary and its verified reports. The teaching capture fixture originally requested `server` from a bundle containing `mcu-server`; the corrected lookup verified the packaged executable against its manifest.

| Private guest suite | Control | Candidate |
| --- | --- | --- |
| `rust-focus-guard` | passed | passed |
| `rust-operator-ui` | failed | failed |
| `rust-production` | passed | passed |
| `rust-saved-workflows` | passed | passed |
| `teach` | failed | failed |
| `rust-foreground-lease` | passed | passed |
| `rust-desktop-space-guard` | passed | passed |
| `rust-session-owner-crash` | failed | failed |
| `worker-health` | failed | failed |

The unpacked candidate contains 35,493,887 bytes. The same-day baseline contained 35,412,933 bytes.

## Foreground policy and test reporting

The distribution gate passed at `77ef82a7`. The final unpacked bundle measured 35,493,903 bytes. The same-head installed-worker gate selected 101 suites and executed zero. The foreground-lease suite and companion Space/pixel assertion passed on that binary. The worker-health suite read the real worker heartbeat and then stopped before its assertions with `accessibility_permission_required`. The guest also verified that deliberately missing a worker bundle or a compiler input produces a failed JSON receipt with the original error and exit code.

The session-owner fixture previously requested two mutually exclusive launch modes. After correcting the mode, the server identified a second problem: the fixture requested migration-only tools over a public connected session. The rerun at `81364bd2` used the public tools with the same packaged binary and passed. Detailed outcomes and receipt hashes are in the [ownership verification index](ownership-verification.json).

## Release build and fixture compilation

At `0c4e112a`, the signed app and E2E fixtures select the same product packages in Cargo. With a single change to an engine source file, the old fixture phase took 106.7 s and recompiled the engine library. The new fixture phase took 25.7 s and reused the already-built product engine. It relinked only the transport example. This comparison used the same source bytes, arm64 host, release profile and three example targets. A warm fixture-only invocation took 1.37 s.

The full host build step in the distribution gate took 207.2 s, including 177.7 s building and signing the product. This is a separate measurement. The macOS 27 guest verified the signed distribution and exercised all three generated native fixture executables. After sharing dependencies, the three unstripped examples grew by 109,968 bytes in total. The follow-up at `1459d8a8` strips their staged copies, reducing the original 4,940,768 guest bytes to 4,104,024. With the product code already compiled, the full host build step in the later gate took 15.4 s. The signed product remained 35,493,903 bytes. The guest reverified telemetry, preference restoration and a real engine health response from the smaller executables. All eight aliases kept their ordered paths, source roles and executable modes. Together they fell from 31,706,376 to 30,930,240 bytes. The final ordinary matrix selected 101 suites and stopped before guest startup at the signing identity check. See the [build verification receipt](build-verification.json).

## Clipboard fixture build

At `8c0e6db3`, the native driver produced the same signed and unsigned clipboard executables byte for byte as the previous builder. The macOS 27 guest ran both against AppKit. Each passed text, HTML, binary read/write and invalid-write checks, and the native pasteboard was restored. The host checks also covered cold and warm builds, corrupted cache entries, source-only and producer-only changes, compiler and signer failures, and competing writers using different source inputs. [Build and guest receipts](build-verification.json)

## Committed test selection

At `9e7256c8`, a clean checkout can compare with a recorded Git commit using `--base`. For a single edit to `e2e/rust-press.ts`, the commit-baseline plan preserved the same five suites selected before committing. The working-tree-only preview still returned the four default suites. The native planner and VM preview recorded the same full object ID. The guest exercised tracked and untracked changes, renames into documentation, explicit suite overrides, tags, and invalid references, including a literal Git path that looks like a commit dereference. [Planner verification](planner-verification.json)

## Repeat

Run `./scripts/mcu-dev architecture --modules` for the current graph, `bun run check:source` for the source gate, and `bun run check:rust` for Rust formatting and lint. Use `./scripts/mcu-dev plan --suite <name>` for coverage and `bun run vm verify --suite <name>` for the guest. Repeat `--suite` to group related checks. Read the returned session result, individual suite exit and independent fixture receipt. For a distribution-only run, select `native-distribution` alone.

The development drive retains the detailed audit under `workspace/artifacts/mcu-governance-20261128`. The evidence index records hashes rather than machine-specific absolute paths.
