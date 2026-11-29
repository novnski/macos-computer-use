# Gate 2 inventory: legacy Swift, native interop and compiled fixtures

Taken at `924eed525ae40b3a3940dcfb7afc16a08fdb4f2a` against frozen baseline
`c65e63eed0bfa68a1fee27ec283e65c6a197c31e`, before any removal. The 79 historical `native/` files it
identifies were then retired and no other source was removed. It names the
caller of every tracked Swift, C and Objective-C source, separates historical runtime from live
test and development inputs, and states what a retirement must prove. The
[caller manifest](gate-2-swift-callers.json) has one row per source. Results here are static
analysis of Git blobs and host type-checks. Guest acceptance is separate.

## Counts

| Location | Swift | C, Objective-C, header | Role |
| --- | --- | --- | --- |
| `native/` | 90 | 1 | Swift worker sources, last changed at `c7bb87d2` |
| `e2e/` | 89 | 6 | Independent compiled fixtures and probes |
| `design/` | 29 | 0 | Offscreen design renderer and prototypes |
| `scripts/` | 1 | 0 | `icon.swift` |
| `crates/` | 0 | 2 | Interop compiled by Cargo build scripts |

The Swift set is unchanged between the frozen baseline and this commit. One C file was added
(`crates/mcu-dev/src/process_snapshot.c`).

## What ships

The package contains six Mach-O executables, all Cargo binaries (`crates/mcu-dev/src/build_targets.rs`
`PRODUCTS`). The build manifest of `ec3a2927` (sha256 `a477a7f3…741d`) records their link
dependencies: none names a Swift runtime library. The bundle has 14 files and no Swift, JavaScript
or TypeScript entry. The only Swift-built executable is the development helper
`dist/clipboard-bridge`, listed in the support manifest as `swift:native/Clipboard.swift` and
never packaged.

The two crate interop sources are live build inputs:

| Source | Caller |
| --- | --- |
| `crates/mcu-engine/native/exception_boundary.m` | `crates/mcu-engine/build.rs:4,34`. The Objective-C exception boundary allowed by the migration contract |
| `crates/mcu-dev/src/process_snapshot.c` | `crates/mcu-dev/build.rs:2`. `scripts/mcu-dev:59` lists it among the driver's rebuild inputs |

## `native/`: 12 live inputs, 79 historical

`git rev-parse REV:native` is `0c58434bc7f3b25d940749a17371df1377caad69` at `c7bb87d2`, at the
frozen baseline and at this commit.

| Files | Caller | Root |
| --- | --- | --- |
| `Permissions`, `Browsers`, `Feedback`, `Capture`, `PrivacyStatus`, `ForegroundPolicy`, `SetupScenes`, `InterfaceKit`, `InterfaceArt`, `MenuBarArt` | `contracts/verification/setup-preview.json:14-23`, read by `crates/mcu-dev/src/host_checks.rs:50-88` and `e2e/setup-preview-sources.ts:2` | `mcu-dev check`, `check-source`, `setup-preview --check`. Registry row `legacy-baseline-setup-ui-preview` |
| `ClipboardCore`, `Clipboard` | `crates/mcu-dev/src/clipboard_fixture.rs:15` | `mcu-dev build`, `build-support`. Run by `e2e/paste.ts:101` (`paste`) and `e2e/lease-video.ts:159` (`lease-video`, parked) |

The other 78 Swift files and `ObjCExceptions.h` had no compile entry in that tree:

- `scripts/build.ts` compiled the worker (every `native/*.swift` except `Clipboard.swift` and
  `ScriptRunner.swift`, with the bridging header) until `f651306c` on 1 November 2026.
- The frozen comparison baseline is rebuilt from Git. `scripts/rebuild-legacy-baseline.ts:15` pins
  `c7bb87d2` and builds from `git archive` and a detached worktree. Suites reach the result through
  `MACOS_COMPUTER_USE_LEGACY_BASELINE_ROOT` and a manifest hash. No suite reads `native/` for it.
- `e2e/setup-ui.ts:261` listed `native/` for its manual `live` and `consent` modes. No registry
  row, package script or `mcu-dev` command runs those modes or `chrome`. The frozen scope contains
  `setup-ui.ts preview` only. The `live` list omitted the bridging header that
  `native/SafeReplies.swift` has needed since `0cd51a30`, so it did not type-check
  (`cannot find 'MCUCatchException' in scope`). The complete historical set with the header did.

Remaining mentions do not compile anything: a provenance string in
`crates/mcu-engine/src/native_desk_display.inc.rs:55`, owner strings in
`scripts/export-research-map.ts:163-177` (no caller), provenance comments and feature documents.

### The manual modes against retained contracts

The 13 steps recorded for `live` on 16 October 2026 divide as follows. One is the legacy build.
One opens the Chromium extension page, retired by scope decision. `chrome` is retired entirely and
its `extension/` inputs left the tree in `4dede4a5`, before the frozen baseline. Ten describe
retained operator and setup behavior owned by the Rust product: `rust-operator-state`
(`crates/mcu-e2e/src/operator_state.rs:66-143`, paired guest
[evidence](compact-1.0-operator-state-evidence.json)), `rust-operator-ui` and `rust-app`. `consent`
maps to `rust-capture-confirmation` and to the retained preview states in `e2e/SetupPreview.swift`.

Two items have no located native assertion and stay open independently of these sources: a target
that quits leaves the status menu, and Done closes the setup window. Final-candidate results for
`rust-operator-ui` and `rust-app` belong to Gate 4.

### Retirement

The 79 files were retired in one change and the 12 kept. `e2e/setup-ui.ts` is unchanged, so the
assertions of the manual modes stay in that file. Its `live` and `consent` builds did not compile
before and do not compile now. `buildLive()` still lists `native/`; making it stop with the source
pin instead requires splitting that file first, because the commit hook refuses staged files over
20,000 bytes and it has 46,053. `docs/SETUP-UI.md` and `docs/features/interface.md` record the
modes as historical results with the pin. No registry row, alias or runner was added for them.

Historical source stays reproducible from immutable Git:

```sh
git rev-parse c7bb87d2ddc83566b4f98755865ab03b86f6a66c:native   # 0c58434bc7f3b25d940749a17371df1377caad69
git show c7bb87d2ddc83566b4f98755865ab03b86f6a66c:native/Worker.swift
```

`scripts/rebuild-legacy-baseline.ts` remains the offline reconstruction of the legacy binaries. It
never installs or launches them.

Controls, identical before and after:

| Control | Expected |
| --- | --- |
| `./scripts/mcu-dev setup-preview --check` | `setup UI preview typechecks` |
| `./scripts/mcu-dev check-source` | exit 0 |
| `./scripts/mcu-dev build-support` | Prints `Swift cache hit: clipboard-bridge`. `build/swift-cache/clipboard-bridge.json` keeps its key and sha256 |
| `git ls-tree -r --name-only HEAD -- native` | 91 before, 12 after |
| Guest kit: `native/` against the pinned blobs, preview type-check, clipboard helper compile | 5 checks pass on each side |

`paste` and `lease-video` stage their worker through `e2e/test-worker.ts`, which turns on test
grants. They are not part of this proof and belong to the final matrix.

Host type-checks on exported trees gave exit 0 for the preview list and the clipboard pair with all
91 files present and with the 79 removed. The preview log digest was identical.

### What the proof covers

Build, cache and package parity is proven on the host:

| Evidence | Before the removal | After |
| --- | --- | --- |
| Preview compiler: `swiftc -typecheck` of the contract list, through the driver and directly | exit 0, log `1e4ab07b…` | exit 0, same log |
| Clipboard helper, unsigned bytes | `522e0199…` | identical |
| Signed `dist/clipboard-bridge` and its cache key | `240dec42…`, key `d59dd21c…` | identical, cache hit |
| Six unsigned Cargo outputs | built | byte-identical |
| Two bundle executables with the signature removed | built | byte-identical |
| Private package of the removal commit | not applicable | 14 files; the unpacked copy passes `codesign --verify --deep --strict` |

The builds were ad hoc development builds. The guest ran the pre side on `ec3a2927` and reported
the same preview log digest and helper bytes as the host. The post side waits for a build of the
integrated commit.

UI coverage is not part of that proof and stays open:

- The preview was compiled, not run. `legacy-baseline-setup-ui-preview` launches
  `e2e/SetupPreview.swift`, which activates itself, lists running applications for its menu rows
  and captures a screen region around its menus (`e2e/SetupPreview.swift:330-339`, `366-372`,
  `426`). That scope is the reason it was left out, not signing: `e2e/sign.ts` signs fixtures ad
  hoc inside a virtual machine after checking the hypervisor flag. The run needs its own acceptance
  in an ordinary guest session with the guest's existing grants.
- Two recorded `live` assertions have no native counterpart: a target that quits leaves the status
  menu, and Done closes the setup window. They are product-coverage gaps whether or not the Swift
  sources are in the tree.

## `e2e/`: fixtures and probes

Every row is in the manifest. By strongest registry class reaching a live caller:

| Class | Sources | Notes |
| --- | --- | --- |
| Ordinary | 72 | 13 also have a Rust runner caller inside the `mcu-e2e` module tree |
| Parked | 17 | Callers are parked suites only |
| Explicit | 3 | `CaptureDisplayFixture.swift`, `InventoryIdentityCensus.m`, `RustActionPerfFixture.swift` |
| Baseline | 1 | `SetupPreview.swift` |
| No rooted caller | 2 | `CaptureProbeOracle.swift`, `runtime-slider-fixture.swift` |

`CaptureProbeOracle.swift` has had no caller since it was added in `3230a3fa`.
`runtime-slider-fixture.swift` is named only by `e2e/runtime-slider-fixture.ts:93`, reached only
through `e2e/runtime.ts`, which no registry row, package script or Rust driver runs here or at the
frozen baseline. Three Rust runner directories
(`intervention`, `perception_fingerprint`, `start_window_wait`) name fixtures but are outside the
`mcu-e2e` module tree at this commit, so they are not counted as callers.

## `design/` and `scripts/icon.swift`

`design/render.ts:36-39` compiles all 29 design sources as one set by listing `design/Kit`,
`design/Prototypes` and `design/Render`. It is a manual entry (`design/README.md:40`). Its Rust
successor `crates/mcu-dev/src/design_render.rs` is outside the module tree at this commit. The set
stays until the paired renders pass.

`scripts/icon.swift` had no caller at the frozen baseline or at the inventory commit. Its last
callers, `scripts/build-legacy.ts` and `scripts/build-rust-app.ts:324`, left in `4dede4a5`. Its
header describes rendering icons for the retired extension. The product icon is compiled by
`actool` from `assets/AppIcon.icon` (`crates/mcu-dev/src/resources.rs:105-118`) and no code falls
back to the script. It was retired after this inventory; its bytes are at
`924eed525ae40b3a3940dcfb7afc16a08fdb4f2a:scripts/icon.swift`.

## Reproduction

All counts come from `git ls-tree -r 924eed52` and blob contents. A mention is a repository path,
a file name, or a listing of a directory; listings and constructed names were read by hand.
Liveness follows registry rows, package scripts, Rust module trees and the `mcu-dev e2e` dispatch.
The scripts, full maps, per-file blob ids and type-check logs are in
`/Volumes/iulianT7/workspace/artifacts/mcu-compact-rust-migration/run-20261129-191620/workers/W14`.

## Source retirement and reproduction

The working tree retains ten setup-preview compiler inputs and two clipboard helper sources under `native/`. The historical worker, bridging header and retired extension icon generator remain recoverable from Git. The original manual assertions are intact in `e2e/setup-ui.ts`, and its registered preview uses its original inputs.

The first comparison and post-cutover checks are recorded under `/Volumes/iulianT7/workspace/artifacts/mcu-compact-rust-migration/run-20261129-191620/receipts/` in `w14-native-retire-pre`, `w14-native-retire-post` and `package-surface-swift-retire`. The W14 kit rebuilds the preview compiler and clipboard helper from the pinned inputs on macOS 27. The package-surface kit verifies six executable identities, resources, native linkage and the frozen public catalogs. Historical UI behavior and certificate-signed acceptance remain separate gates.
