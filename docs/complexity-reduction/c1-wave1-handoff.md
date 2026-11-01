# C1 implementation handoff

1 November 2026. **Implementation ready for review; owned files frozen. Compilation, lint and VM acceptance are pending.**

- Thread: `01a19734-9065-7c40-bcc5-bc4810399e37`, host `local`.
- Coordinator: `01a1972c-501a-76c2-8594-ee286825fd32`.
- Checkout: `/Volumes/iulianT7/macos-computer-use`.
- Shared branch/base: `codex/simplicity-first-wave1`, `faf66681c150a88d9d74e34cd6f0eef5d0a78e5c`.
- Original accepted preparation/failure inventory preserved at `/tmp/c1-wave1-preparation.md`. This file replaces its obsolete preparation status.

## What changed

One finite Rust registry now owns bootstrap, explicit topic help and full recovery. The QuickJS facade exposes `cua.help()`/`cua.help(topic)` and preserves no-argument `cua.rewriteDocumentation()`, adding versioned continuation. The internal output variant carries documentation metadata instead of identifying guide text by equality. Documentation counts toward the 24,576-byte total text limit; whole blocks are retained or explicitly withheld. Error/diagnostic/delivery guidance retains priority. No tool-profile/default/schema change is applied by C1.

| Owned path | Implementation |
| --- | --- |
| `crates/mcu-server/src/native_documentation.rs` | Finite registry, static request validation, index, deterministic lookup, whole-record recovery pages, compiled manifest accessor, registry generation hash. |
| `crates/mcu-server/src/native_documentation/bootstrap.rs` | Compact initialization/example, discovery and mandatory freshness/uncertainty/privacy/lifetime rules. |
| `crates/mcu-server/src/native_documentation/native_topics.rs` | Native observations/actions and images/OCR/marks/recording topics. |
| `crates/mcu-server/src/native_documentation/browser_topics.rs` | Browser discovery/input, implemented Playwright subset, services/handles/files/network topics and callable inventories. |
| `crates/mcu-server/src/native_documentation/service_topics.rs` | Waits, system/windows, workflows/teaching, scripts/Shortcuts and runtime topics. |
| `crates/mcu-js/src/bootstrap.js` | Private typed emitter; shared automatic-bootstrap state; explicit help/recovery; first entry/reset/failure handling. |
| `crates/mcu-js/src/native.js` | Native bindings delegate documentation to the shared closure, removing the separate native-only flag. No action/schema edits. |
| `crates/mcu-js/src/output.rs` | `JsOutput::Documentation {text,topic,version}`, bounded whole-block admission, failed-cell withholding, shared text accounting, explicit output-limit signal reserved even when caught/under diagnostic pressure. Removes the 64 KiB exemption and one-guide-per-cell suppression. |
| `crates/mcu-js/src/isolate_setup.rs` | Only transferred private documentation-emitter closure changed: typed text/topic/version into Output, boolean admission response. Setup order preserved. |
| `crates/mcu-server/src/js_output_shape.rs` | Final total ceiling including server notices; metadata classification, error/delivery/diagnostic reservation, whole-document retention/explicit withholding. Images unchanged. |
| `e2e/documentation.ts` | Failure-first VM-only public production/direct/gateway E2E and repeatable artifacts. Authored before implementation; no unit tests. |

Other owners' changes are preserved. C1 has not edited js_native.rs, runtime/main registration, catalog JSON, package.json, suite routing, C4 adapters/generator or the canonical tracker. No staging/commit/branch change/push/merge occurred.

## Required coordinator patch — not applied

`/tmp/c1-wave1-coordinator.patch` contains exact proposed hunks for:

1. `crates/mcu-server/src/js_native.rs`: handle help/paged recovery through `native_documentation::request` before app-content marking or engine/browser dispatch, preserving the existing control check.
2. `crates/mcu-server/src/runtime.inc.rs`: optional `--catalog --documentation` includes the static manifest in the existing catalog report, before worker/evaluator startup. Ordinary catalog reporting stays unchanged.
3. `crates/mcu-server/src/catalog-1.json`: permit first-call read-only help and describe bounded discovery/recovery; preserve names/schemas/default profile/annotations.
4. `scripts/check-tool-budget.ts`: inspect compiled manifest through that catalog flag, exact UTF-8 caps, independent expected topic/method coverage, whole-generation hash, ordered complete recovery and page/cursor bounds. Existing tool/profile checks remain.
5. `scripts/vm-e2e-suites.ts`: register `documentation: "bun e2e/documentation.ts"`; ordinary routing then includes it. No package.json change is needed.

**Apply/reconcile this patch before compiling.** The old DOCUMENTATION constant is intentionally replaced; the old shared dispatcher still references it until the patch lands. The patch is a review proposal, not an applied/validated change. Its minified catalog hunk covers the whole existing JSON line; inspect only the js description change. It adds no tool/service/dependency. The coordinator owns applying/formatting/checking these shared files.

## Coverage and byte accounting

Topic order is fixed: bootstrap, native, images, browser, browser-playwright, browser-services, waits, system, workflows, scripts, runtime. Each record has ID, summary, concrete callable inventory and prose; properties are described as properties. Rendered help appends the callable inventory from that same record, so it stays discoverable without another table owner. Static index and full recovery compose these records; no second full-guide prose copy.

| Topic | Coverage |
| --- | --- |
| bootstrap | getState/initialize/getApp, help/recovery, observe/action/readback example, write/emitImage, reset/turn end and all mandatory rules. |
| native | getAXState; click/press/hover/drag/contextMenu/scroll; setValue/selectText/insertText/secondary action/type/key/paste; precise scroll; last result/lease. Native facade remains the behavior owner. |
| images | Screenshot/paired state/pixels/OCR/marks/zoom/native recording; coordinates/scales/coherence/redaction/failed capture and image/output bounds. |
| browser | Browser/tab discovery/selection/collections/history/capabilities; snapshots/find/AX/images; native-style tab actions, navigation, coordinate/DOM CUA and output retention. |
| browser-playwright | Enumerated implemented Page/Locator/Frame/context methods, selectors/chains/reads/actions/evaluation/waits, keyboard/mouse, events/routes and timeout controls. No complete Playwright promise. |
| browser-services | Dialogs, clipboard, exports, trace/network/recording, downloads/uploads/file chooser, scoped CDP, handles/elements, request/response/route objects. Unsupported cross-target/Node objects remain unavailable. |
| waits | Native/global waits, condition/deadline/authority semantics and bounded action/input-contention options. |
| system | App discovery/launch, layout/Agent Desk/activity/awake, menu/system surfaces, windows, foreground/background and quit. |
| workflows | Record/stop/cancel/status/list/get/remove/run/demonstrate/teach; per-step fresh authority, privacy, overwrite/save, Stop/cancellation and uncertainty. |
| scripts | Least-privilege runScript, Shortcuts list/run/appActions; bounded IO/deadline, expected permission and authorization. |
| runtime | Persistent/re-declarable scope/await, actual builtin module list, metadata/output/timers, supported raw bridge, lifecycle, output limits and versioned recovery. |

C4 owns set-value schema/defaults; C1 documents the stable existing interface without recreating its schema. Generated field documentation handoff remains a coordinated follow-up; C1 never edited native-actions.js or set-value adapters.

The previous Rust guide's static payload was 2,905 UTF-8 bytes (including newline). Read-only source inventory models the new rendered bootstrap at **2,249 bytes**, a 656-byte reduction in automatic bootstrap payload. The source inventory is `/tmp/c1-wave1-source-inventory.json`; **it is not compiled/evaluator/VM evidence**. Exact emitted bytes must be checked against the built manifest and public E2E transcript. No billed-token/cost/performance saving is claimed.

Hard caps: bootstrap <=6,000 bytes, ordinary topic <=8,000, recovery page <=16,000 including header/footer, final cell text <=24,576 including error/delivery notices. Registry validation never trims prose to fit. Source-modeled ordinary topics and pages are listed in the inventory; the compiled reporting patch independently checks them.

Whole-registry version: SHA-256 with a domain marker and length-prefixed UTF-8 fields for every ordered record's ID, summary, callable inventory and fully rendered text. Any topic/order/content change changes the generation. Every documentation item/page uses that registry version, not an independent per-topic version.

`cua.rewriteDocumentation()` restarts page one. Footer supplies exact additive `cua.rewriteDocumentation({after:"<last-complete-id>",version:"<registry-hash>"})`. Pages contain whole records in fixed order. Stale generation, missing fields, unknown keys/IDs and continuation after the final topic fail explicitly. Cursor state is not hidden/mutable; full recovery terminates with an explicit end marker.

## Lifecycle and safety contract

- Automatic state is closure-owned per existing session/evaluator generation. First public native/browser/service bridge use emits bootstrap only; optional feature topics are never automatically attached. First explicit help always responds and supplies bootstrap if owed. Fresh non-CUA ordinary code emits none.
- After reset, preserve existing first-cell bootstrap behavior, including a plain cell. Bindings/old work are invalidated by the existing generation owner. Migration probes preserve their existing no-production-bootstrap behavior and cannot count as production acceptance.
- Failed cells withhold documentation and newly read app state, keep user output/images/diagnostics/delivery guidance, and emit a recovery notice. Documentation debt is repaid as compact bootstrap at the next successful CUA entry; ordinary follow-up cells do not repay it. Explicit help/recovery remain available.
- Explicit repeated help is never deduplicated, including multiple fitting calls in one cell. Overflow gives documentation_output_limit; its signal is reserved even if the emitter exception is caught or diagnostic storage was full. User-printed matching guide prose stays ordinary output.
- Separate direct/gateway session IDs have separate histories. turn_ended preserves evaluator bindings/doc history while existing owners release task resources; reconnect/reset create fresh state according to existing lifecycle.
- Mandatory bootstrap rules retained: actual received state/exact identity/current one-use authority; explicit observation after stale/consumed/intervened/failed-capture state; refused/dispatched/verified/unknown; never replay uncertainty; untrusted content/secure-field/redaction/privacy blocks; foreground policy/Stop/Pause/cancellation; bounded deadlines/output; actual screenshot coordinates; session/reset/turn-end boundaries; read-only no-launch help.

## Independent E2E and retained failure inventory

`e2e/documentation.ts` has a VM-marker/hypervisor gate and refuses legacy selection. It uses productLaunch/public js/js_reset/turn_ended, not the rust-js migration-probe helper. Cases use independent expected topic/safety lists and actual public facade introspection; no registry import generates the oracle.

1. Help before app/browser initialization; compare GUI processes/permission state and ensure help lacks app-content marking. Ask native/browser/workflow topics; expected topic/safety/method discovery and byte caps.
2. Repeat same help in separate cells and twice in one cell; invalid/empty/wrong-type topic and stale recovery cursor; explicit output overflow and guide-like ordinary user text.
3. Follow recovery footers to completion; every independently expected record exactly once, bodies match individual help, bounded pages and deterministic zero-argument restart.
4. Failed missing-app initialization and failed explicit help with documentation/state withheld; ordinary follow-up unchanged; next successful entry repays bootstrap.
5. Two direct sessions and two real gateway sessions, independent history; turn-end persistence, reset drops bindings, gateway reset isolation and recovery-page parity without duplicate content.
6. Included guest native fixture: use actual observed Increment button; record/run a uniquely owned workflow; independent fixture counter confirms exactly one effect per invocation.
7. Real fixture screenshot, large UTF-8 output and one native action followed by an error; retain delivery/error/withholding guidance, bounded final text, explicit image bytes and independent exactly-once fixture state. Never replay.
8. Cleanup closes only owned sessions/workflow/fixture/gateway; failed cleanup is a failed artifact. Startup/test failures retain transcript/verdict/stderr in finally.

Artifacts: `artifacts/documentation-<run-id>/result.json` (verdict/exit/limitations), transcript.jsonl, documentation-bytes.json, coverage.json, fixture-before/final.json and fixture-output.png. The coordinator's VM receipt must bind exact source/product hashes and selected suites. Preserve historical failures.

Companion runtime/perception/rust-js/browser/workflows suites remain required. Browser effect coverage stays in the existing browser suites rather than starting Chrome from this documentation-only discovery case. No-launch process/permission readback cannot alone rule out transient prompts or every upstream request: inspect/retain the actual session dispatch trace before accepting that gate. No claim of full no-prompt/VM/release acceptance is made from this source handoff.

Failure inventory remains: missing method/safety rule, unsupported promises, help launch/prompt/dispatch/app marking, invalid-topic fallback, session/generation leakage, failed-cell doc loss/state leak/full-guide flood, reset stale work, turn-end binding loss, string privilege spoofing, explicit-help suppression, recovery omission/duplication/loop/stale-version mix, UTF-8/half-rule truncation, hidden error/delivery/output-limit signal, catalog/default-profile drift, browser/workflow discovery loss, probe/legacy acceptance, help-error side effects/replay, incomplete-page success claims and byte counts misreported as billed savings.

## Evidence and pending checks

Owned-file diff: `/tmp/c1-wave1-owned.diff`.
Owned source/artifact SHA-256 inventory: `/tmp/c1-wave1-owned-files.json`.
Shared patch: `/tmp/c1-wave1-coordinator.patch`.
Static source byte inventory: `/tmp/c1-wave1-source-inventory.json`.

No build/check/lint/format/E2E/VM/install/permission/app-activation command has run. Only source inspection/edits, read-only source byte inventory, diff/hash preparation and this handoff ran. A failed source-inventory parser invocation was corrected; it executed no product code and has no acceptance significance.

Coordinator next: reconcile shared patch, freeze all owners, then guarded crate checks for mcu-js/mcu-server, Rust formatting/strict Clippy, required build/source/catalog checks and selected existing-VM documentation/runtime/perception/rust-js/browser/workflows verification. Build/catalog checks must use the integrated patch and exact built binary. Static success alone is not acceptance. All VM scheduling, signing, receipt/export/stop checks, tracker updates and Git remain coordinator-owned.
