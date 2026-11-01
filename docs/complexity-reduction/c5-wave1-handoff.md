# C5 Wave 1: shipped artifact discovery and Wave 2 handoff

1 November 2026. **Discovery reviewed/accepted by coordinator. Implementation and runtime/release acceptance pending. Chat idle at discovery boundary.**

- Chat: `01a19734-cdd8-7230-94b4-7e950ecc33b2` (local), “C5 — Shipped artifact inventory”.
- Coordinator: `01a1972c-501a-76c2-8594-ee286825fd32` (local).
- Checkout: `/Volumes/iulianT7/macos-computer-use`; branch `codex/simplicity-first-wave1`; inspected HEAD/base `faf66681c150a88d9d74e34cd6f0eef5d0a78e5c`.
- Only this file was written; unrelated work preserved. Required plans/instructions/manifests and current owners read; no historical source imported. Coordinator retains source, Git, checks and VM ownership.

## Decision and evidence boundary

**Shared Node/ESM chunks are inapplicable to the intended Rust shipping graph.** `scripts/build.ts` selects `build-rust-app.ts` plus separate E2E support; `scripts/release.ts` selects `release-rust.ts`; package bin/start select native `mcu`. Rust packaging copies seven native executables, browser-target extension outputs and skills, with no `dist/*.js`, Node/Bun, node_modules, research or fixtures. Its generated npm manifest has native bin, no Node engines requirement and `dependencies: {}`.

Package execution/parity remain unverified. Retain manifest completeness work; no optimization/deletion proposed.

Six old `dist/*.js` bundles total 1,520,915 raw / 411,228 summed gzip bytes, mtimes 31 October 2026 19:27:37 UTC, with no matching receipt established: **stale comparison outputs, not savings or shipping bytes**. `build-legacy.ts:408`, `release-legacy.ts:243` and `packaging/npm/package.json` retain that graph and external MCP/Zod/Playwright/ws. Rust release does not read the legacy npm template. Retirement waits for replacement acceptance.

## Available output identities and sizes

Read-only inspection of existing output; no binary was executed, built, signed or installed. Current app is `build/macOS Computer Use Worker.app`, build ID `7d0297ff0323a543`, `universal: false`, package version `0.1.0`. Its embedded source is older: commit `1af72c192a9d690c54e38dc0735bd4672f7a7181`, tracked-diff SHA256 `7fc020df060c9c8e477bea0930bd658b249612b033f49099a1f33ecb9117c89a`, `dirty: true`. It is **not an exact current-HEAD candidate**. Embedded manifest SHA256 is `027e12f06f5ffac7284f39a71d67d036eca004446ff5dd5881cb22beb44f3c84`; external receipt is `build/rust-build-2026-11-01T11-42-45-763Z.json`.

Below, paths are app-relative; `B/` means `Contents/MacOS/`. All executables are 0755. Gzip is in-memory `gzip.compress(bytes,mtime=0)`, not distributable size or startup timing. Edges are source-derived.

| Shipped component/path | Owning source and required package edges | Existing raw / gzip bytes |
| --- | --- | ---: |
| `B/macos-computer-use-worker` | `crates/mcu-app`; linked engine/browser/protocol/telemetry/GPUI. Shared engine/UI, bundle resources and signed helper identities. | 11,951,184 / 4,964,455 |
| `B/mcu` | `crates/mcu-cli`; engine/protocol. Canonical app, sibling server/gateway/browser host, Resources/mcp; installer/configuration. | 3,905,776 / 1,450,970 |
| `B/mcu-server` | `crates/mcu-server`; engine/browser/JS/protocol/telemetry/Rust MCP SDK. App engine socket; embedded catalog/QuickJS. | 16,831,072 / 6,583,270 |
| `B/mcu-gateway` | `crates/mcu-gateway`; protocol/telemetry/Rust MCP SDK. Sibling server and app socket; proxy/control/daemon. | 3,594,128 / 1,311,619 |
| `B/mcu-browser-host` | `crates/mcu-browser`; engine/protocol/telemetry. Native messaging and authenticated recovery; installed browser external. | 3,254,864 / 1,270,197 |
| `B/mcu-substitution-guard` | `crates/mcu-substitution-guard`, engine. Sibling child restores temporary substitutions. | 655,024 / 268,014 |
| `Contents/Helpers/macOS Computer Use Scripts.app/Contents/MacOS/macos-computer-use-scripts` | `crates/mcu-scripts`; separate identity/usage/Apple Events entitlement; engine prepares verified private helper copy. | 648,992 / 267,161 |
| `Contents/Resources/mcp/extension/{background.js,setup.js,setup.html,manifest.json}` | `extension/{background.ts,setup.ts,setup.html,manifest.json}`; browser-target outputs. Needs worker/page/three icons. | 275,402 / 67,380 summed gzip; raw 263,953 / 4,978 / 5,381 / 1,090 |
| `Contents/Resources/mcp/skills/macos-computer-use/SKILL.md` | `skills/` recursive copy; CLI install-skill. | 19,640 raw |
| `Contents/Resources/{AppIcon.icns,Assets.car}` | `assets/AppIcon.icon` → actool. | 50,670 / 1,920,232 raw |
| Main/helper `Contents/Info.plist` | Builder-generated identities/executables/build/OS/usage metadata. | 843 / 1,544 raw |
| `Contents/Resources/rust-build-manifest.json` | Build-owned contract; recovery attestation and test selection. | 17,011 raw |
| Main/helper `Contents/_CodeSignature/CodeResources` | Codesign; nested-first signing. | 6,705 / 2,200 raw |

Existing app: 19 files, **43,135,287 logical bytes**; no icon16/32/128 PNG. Six helper/CLI hashes match embedded receipts. Main measured SHA256: `47f27b1dbce198be1b4095048108dc323b9841d561e223644382b502630cd699` (external only). No fresh signature validation.

Receipts retain full hashes. Older universal receipts point to the same mutable path, not current bytes. No `build/release-rust` directory existed; channel sizes unavailable.

## Embedded code, development outputs and release channels

`mcu-js/src/isolate_setup.rs:139` compile-embeds 20 JS sources (190,861 source bytes at non-frozen inspection): hoist/buffer/runtime, native/browser factories and bootstrap. `production_catalog.rs:41` embeds seven catalog JSON pieces. Source bytes are not compiled-size attribution. QuickJS user-module loading and Chromium extension JS create no shipped Node ESM chunk target.

`build-e2e-support.ts` creates a **distinct developmentOnly v1 manifest** at `build/e2e-support-manifest.json` and `dist/rust-build-manifest.json`, bound to bundle build ID. All eight existing outputs match it:

| Development-only path | Existing bytes | Owner/origin |
| --- | ---: | --- |
| `dist/{mcu-server,mcu-gateway,mcu-substitution-guard,mcu-browser-host}` | 16,831,072 / 3,594,128 / 655,024 / 3,254,864 | Copied verified signed-bundle helpers, not separately shipped product copies |
| `build/rust-telemetry-probe` | 682,080 | `mcu-telemetry` example |
| `dist/rm044-transport-fixture` | 3,214,304 | `mcu-engine` example |
| `dist/mcu-owner-protocol-fixture` | 427,776 | `mcu-engine` example |
| `dist/mcu-browser-probe` | 1,215,024 | `mcu-browser` development probe |

Swift/Electron/GTK fixtures, Node/Bun runners, root npm dependencies, toolchains, eval/research and old dist bundles are development/comparison inputs, absent from the product graph. Their presence in ordinary VM checkouts can mask packaging failures.

Release outputs: `image/<app>` plus README/Applications link, UDZO DMG, stage-only Rust cask, npm tarball with `app/<app>`/README/package.json. npm/Homebrew acquire or stage; permanent registrations use installed native paths. Release/build/provenance receipts are evidence. Public notarization remains separate.

## Source-derived process topology

| Trigger/role | Process owner and lifetime boundary |
| --- | --- |
| Ordinary work | Shared signed app/engine; transient native CLI. `mcu mcp` execs one sibling server per direct client, not per tool request. |
| JavaScript | `mcu-js/src/lib.rs:221` starts a **thread**, lazily creating QuickJS inside server; reset/cancellation own it. README's separate evaluator-process claim is stale relative to this source. |
| Gateway | Per-client proxy, shared lazy daemon, server subprocess per session (`mcu-gateway/src/runtime.rs`, `ipc.rs`); count all extras. |
| Browser | Optional Chromium native host(s); isolated mode launches external Chrome for Testing/multiprocess tree. Host binary also runs transient verified recovery snapshot (`service_session_owner.rs:281`). |
| Engine helpers | App child modes: clipboard, pasteboard lease, screen-access probe. Optional substitution child; nested Scripts helper copied into verified hash-keyed private Application Support cache. |

Icon/root/README findings are source-derived; package-only VM reproduction pending. This is not a census/audit. No Codex/ChatGPT/Luna edge found in inspected owners.

## Existing manifest contract: extend it, do not compete with it

Embedded manifest fields: `version: 1`, `runtime`, `buildId`, `packageVersion`, `source {commit,diff,dirty,generatedDependencyPathsExcluded}`, `universal`, `products[]`. Six products record path, post-sign SHA256/bytes and otool dependencies. Main records path/dependencies and `sealedByBundle: true`, **no hash/bytes**. Existing external `build/rust-build-<timestamp>.json` records all seven final hashes/sizes after outer signing.

Consumers: `product-entrypoints.ts` validates selected helper hashes and codesign for sealed main. `mcu-engine/src/recovery_attestation.rs` authenticates exact manifest bytes against the **loaded app's resource seal**, requiring one browser-host product with SHA256/bytes and ≤64 products. `workflow-provenance.ts` already walks **all** bundle files for final hashes/modes/links and validates support outputs; `workflow-prepared.ts` binds source/dependencies/toolchain. Reuse them.

Proposed additive contract: retain executable `products`; add entrypoint roles and build-derived resources `{path,kind,mode,bytes,sha256,role}`. Inventory emitted extension outputs/copies; independently require manifest/HTML references and native/helper/skill roles. Reject duplicate/absolute/traversing paths, escaping links and unsupported kinds. Keep resources outside the recovery product limit. Coordinate all consumers if schema version changes.

Generate resources before outer signing; final main/outer CodeResources/manifest-self hashes belong in external receipt/provenance. Preserve nested helper signing and Scripts entitlements → helper hashes → embedded manifest → outer sign/strict verification. Never attempt a circular self-embedded final-main hash.

## Follow-up risks grounded in current source

1. **Missing declared icons.** `extension/manifest.json:29` needs icon16/32/128.png; `setup.html:60` also uses icon128. Neither source nor existing app contains them. Rust builder (`:295`) copies only pre-existing source icons; legacy builder (`:398`) generates an iconset. Add owned icon production and declaration validation without relying on stale dist. Browser-load effect remains unverified.
2. **Wrong isolated-browser root.** `mcu-browser/src/isolated.rs:215` uses DIST_DIR/executable parent for both host and extension; app layout separates MacOS binaries from Resources/mcp. No production setter was found; `e2e/rust-browser-api.ts:138,327` masks it with checkout dist. Resolve binary/resource roots separately and test without overrides; do not duplicate assets.
3. **Incomplete manifests/manual lists.** Embedded products omit resources/modes. Installer (`installation.rs:44`) checks signatures/IDs and fixed binary names, not declared resource completeness. Universal E2E has seven literal products. Keep independent test expectations while production shares inventory validation: a valid signature can seal an incomplete build.
4. **Source drift.** Build ID hashes commit/tracked diff/version; source() only records untracked presence, so changed untracked bytes can evade before/after equality. Reuse workflow sourceIdentity. Release `--skip-build` checks clean embedded source/universal/runtime, not current checkout/version/toolchain equality; bind exact prepared generation.
5. **Generation crash/reuse gaps.** Builder's clean stage uses old→previous then new→destination renames, with exception rollback but no durable crash journal. A between-renames crash can leave canonical path absent. Release default output is unique, but explicit `--out` permits recursive overlay into existing staging. Fail closed on reused/mixed outputs and preserve existing native install journal/lock; no second installer.
6. **VM masking/copy lists.** guestInputs includes source/dist/node_modules; VM copies app recursively, and provenance already hashes its full tree. New support paths need coordinated fixed allowlist/receipt changes; app resources need no six-file sync list. Package tests must exclude aliases/legacy fallback. Bundle and dist rust-build-manifest files have distinct contracts.
7. **Channel equality/signatures.** Release verifies signatures/slices/mounted CLI and saves npm pack JSON, but lacks complete extracted npm/DMG file+mode equality receipts. Preserve loaded-code helper attestation and final-main treatment. Signing/host smoke do not establish VM install or notarization acceptance.

## Pre-implementation failures and independent E2Es

Authored before C5 implementation. Oracles are literal public roles/layout, Chromium declarations and actual native-fixture state, independently of generated manifests. No unit tests. Coordinator alone runs one existing VM lane; no host UI/install/fixture/prompt, extra VM, password or benchmark.

| Scenario / failure | Independent procedure and observable contract | Repeatable evidence |
| --- | --- | --- |
| Package-only / checkout or Node masks missing dependencies | Extract DMG and npm; run controller/fixture outside checkout and make checkout/dist/node_modules unavailable to product resolution. Clear Node/module/MCU path overrides; child PATH contains system tools only. Packaged mcu starts direct MCP/raw worker transports, changes fixture counter once, runs documented JS utilities/reset, reconnects gateway, establishes real extension/native-host hello and harmless browser read. All owned code resolves within this generation; no product Node/Bun/Swift process. | Extracted inventory/modes/hashes; sanitized argv/env/cwd, transcripts, PID tree, fixture readback, signature and no-prompt reports. |
| Move / incorrect relative roots | Move intact app between durable guest paths with spaces/Unicode; old root absent. Via new CLI and symlink, without DIST_DIR/APP_PATH overrides, repeat MCP/JS reset, skill/browser dry-run and isolated-browser use. Paths identify new root. Post-install registrations target durable destination; direct configuration from temporary/npx cache refuses. | Before/after inventories, version/resource paths, hello/action readback and explicit ephemeral-path refusal. |
| Missing or corrupt assets / signed incompleteness | Separate incomplete stages omit server, Scripts helper, background.js, setup.js, each icon or skill; include wrong mode, stale/extra file, duplicate/escaping path and altered helper hash variants. Validator names unmet requirement before signing. Separately signed incomplete test artifacts exercise consumer failures; signature failure alone is not resource-completeness evidence. Candidate stays immutable; refused case changes no fixture state. | Variant recipe, inventory, error/exit, signature control and unchanged counter. |
| Clean install / transient source dependency | Native install extracted package into dedicated guest destination; extraction root then unavailable. Verify CLI symlink, all roles, worker/Scripts requirements/entitlements, client/skill/browser setup, real host hello, native read/action, JS/gateway. Missing grants are blocked/degraded, never pass. | Installed generation, signatures/live doctor, configs/backups/paths, fixture state and prompt watch. |
| Upgrade / partial generation or busy-owner kill | Two different-source builds, same signer/designated requirements. Bounded active fixture request makes upgrade refuse with unchanged inventory. Idle upgrade replaces complete generation, preserves grants/data/config and one app owner. Drop mutation reply, observe one counter effect, never replay. Interrupt existing journal transitions; recovery yields complete old/new generation. | Both receipts, before/after inventories, busy refusal, journal-phase cases, PID/readiness/signature evidence and counter. |
| Rollback / partial predecessor or replay | After real upgrade/action, restore exact predecessor through native CLI; registrations remain durable, helper identities/data preserved, counter unchanged. Damaged predecessor or changed signer refuses without replacing valid installation. Repeat recovery/rollback and verify owned cleanup. | Old/new/restored hashes, exits, fixture count, journal/PID evidence; different-source previous-app input. |

Later approved performance coverage must retain app-cold/MCP-start/warm samples against exact bytes. No timing, memory or startup benefit was measured. Immutable session report must name exact source/build, suites and blocked/failed prerequisites.

## Wave 2 plan and ownership requests

Future slices: first asset/root corrections with independent package E2Es; broader promotion-journal/source-identity work separately. Additive manifest/resources plus existing final provenance accepted in direction, shape subject to implementation review. No Wave 2 work until next scoped assignment.

| Follow-up paths | Required work / dependency |
| --- | --- |
| `scripts/build-rust-app.ts` | Icon production reserved for C5 Wave 2, coordinated here; no active Wave 1 coder overlap. Asset validation first; source identity/promotion later. |
| `crates/mcu-browser/src/isolated.rs`, `crates/mcu-cli/src/runtime.rs` | isolated.rs root correction reserved for C5 Wave 2; runtime.rs dependency subject to review. Preserve standalone/dev behavior. |
| `scripts/product-entrypoints.ts`, `crates/mcu-cli/src/installation.rs`, `crates/mcu-engine/src/recovery_attestation.rs` | Preserve products[], recovery cap/hash and sealed-main/external-final-hash order. Do not rewrite recovery_attestation.rs unless reviewed contract requires it. |
| `scripts/release-rust.ts`, `scripts/workflow-provenance.ts`, `scripts/workflow-prepared.ts`, `scripts/workflow-plan.ts` | Reuse source/final receipt identities; exact staging and extracted-channel equality. Existing full-tree walker already covers assets; no VM lifecycle redesign. |
| `scripts/build-e2e-support.ts`, `scripts/vm-e2e-host.ts` | Review existing support allowlists and recursive app sync; edit only for agreed new support path. |
| `e2e/rust-distribution.ts`, `e2e/rust-distribution-installers.ts`, `e2e/universal.ts`; proposed `e2e/rust-package-only.ts` | Independent move/missing-assets/channel cases. Coordinator reserves new test/registration. Native upgrade suite needs different previous-source app; installer-only pass is insufficient. |
| `scripts/vm-e2e-suites.ts`, `package.json`, `docs/RUST-MIGRATION-TASKS.md` | Coordinator alone registers/statuses coverage. Intended suites: universal/runtime/gateway-rust/cli/doctor, rust-distribution/installers, browser transport/extension, native; verify live routing. |

Coordinator accepted Node splitting inapplicable and reserved icon/root ownership. Same-signer/different-source packages and isolated controller remain acceptance prerequisites, not available evidence. No new runtime dependency/manifest/packager or C2/C3 dependency requested.

## Verification and handoff state

Read-only inventory reads exited 0; initial guessed-path/glob failures were corrected. No build/check/format/E2E/VM commands ran under freeze; no signature/grant/browser verification claimed.

Repeat static inventory with agent-python: read embedded JSON, enumerate app files, record size/mode/SHA256 and `len(gzip.compress(bytes,mtime=0))`; compare optional product hashes and independently test extension manifest/HTML asset existence. Re-read source identity first. Exact receipt paths/hashes above identify these historical bytes.

Only this Markdown changed. Discovery accepted; implementation/checks/VM/release pending. Idle until next scoped assignment; no assets generated.
