# Verification of the governance branch

The [machine-readable index](verification.json) records source commits, fixture receipts, suite exit codes and SHA-256 digests. Each comparison used a private development build or the official host/VM gate on macOS 27 arm64. Paid model benchmarks were outside this run.

| Boundary | Verified outcome |
| --- | --- |
| Cargo and Rust sources | Twelve workspace packages, zero package cycles. The original 497 source files formed eleven explicit named-module groups with cycles. At the signed-distribution checkpoint `c642ea1d`, 500 files formed three. Rustc-accepted source layouts, macro arguments, aliases, recursive includes and negative graph cases were checked. |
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
- The three remaining module groups and their proposed redesigns are described in the [cycle map](module-cycles.md). Source graphs cannot prove behavior through every inferred call or mark the remaining designs complete.

## Repeat

Run `./scripts/mcu-dev architecture --modules` for the current graph, `bun run check:source` for the source gate, and `bun run check:rust` for Rust formatting and lint. Use `./scripts/mcu-dev plan --suite <name>` for coverage and `bun run vm verify --suite <name>` for the guest. Repeat `--suite` to group related checks. Read the returned session result, individual suite exit and independent fixture receipt. For a distribution-only run, select `native-distribution` alone.

The development drive retains the detailed audit under `workspace/artifacts/mcu-governance-20261128`. The evidence index records hashes rather than machine-specific absolute paths.
