# C4 wave 1: set-value contract preparation

Updated 1 November 2026. **Implementation ready for coordinated review; checks/runtime acceptance pending.**

- C4 thread: `01a19734-5bca-7890-aec3-7334ab03172c`, host `local`.
- Coordinator: `01a1972c-501a-76c2-8594-ee286825fd32`, host `local`.
- Checkout: `/Volumes/iulianT7/macos-computer-use`; shared branch `codex/simplicity-first-wave1`; assigned base `faf66681c150a88d9d74e34cd6f0eef5d0a78e5c`.
- Approved C4 source/test files and six new paths were edited (including the approved private E2E helper). Generator --write exited 0. No builds, format/check commands, fixtures, VM operations, installs, commits or transfers ran.
- Findings are **source inspection**, not fresh runtime observations. Other owners' files and the canonical tracker remain untouched.

## 1. Contract choice and bounded plan

Use **the existing JSON Schema 2020-12 Tool record for `macos_set_value`** in `crates/mcu-server/src/catalog-3.json`. Move it unchanged to `contracts/operations/set-value.v1.json` and remove the old entry during registration switch. Keep the existing Rust-parsed Tool shape. Filename supplies version 1; tool name supplies identity. No new DSL/library/runtime generator/Zod owner.

Legacy reference: `src/server.ts:526`. No catalog generator was found in scripts/src; regeneration must preserve the promoted source.

Implemented: generated engine/strict bridge declarations, typed MCP/JS/CLI adapters and the transferred production.rs helper. Errors/results/options/cancellation are reused. JS encoding stays handwritten; it offers no definition to remove. service_protocol.inc.rs and native-actions.js are unchanged.

Approved e2e/rust-set-value-public.ts covers public paths/lost replies. Parent retains probe assertions and separate receipt; public failures propagate.

Original catalog entry remains until patches 01/02 apply together: sole ownership is **integration-pending**.

Schema owns fields/limits; adapters preserve aliases, unknown/null handling and length units. Structural validity never creates authority.

## 2. Compatibility table

### Core fields and common options

| Rule | Production MCP | Engine wire | Pilot decision |
| --- | --- | --- | --- |
| Operation | `macos_set_value` | `method:"set_value"`; `EngineRequest::SetValue` | Keep explicit boundary aliases. |
| Observation | Required `observationId` string, exactly 36 UTF-16 units; no UUID-format keyword | Required camelCase string; no length/UUID constraint in serde type | Do not add UUID parsing based on prose alone. Authority validation stays separate. |
| Element | Required `elementId` string, 1–20 UTF-16 units | Required camelCase string; no decoder length bound | Preserve public vs native validation layers. |
| Replacement | Required `text` string, at most 100,000 UTF-16 units; empty allowed | Required string; native limit is 100,000 Rust `char`s; empty allowed | Share limit value, preserve counting rules; no trimming/normalization. |
| Missing/null/type | Missing core fields, explicit null and numbers fail | Serde required strings reject all three | No core defaults. |
| Extra fields | Existing normalizer **strips** undeclared keys when `additionalProperties` is absent | `SetValueOptions` ignores extras | Do not make all decoding strict. |
| Envelope | Optional `expect`, `settleMs`, `effect`, `summary`; no defaults | Separate `CommonActionOptions` | Keep common options outside core type. |
| Envelope bounds | Summary max 200 UTF-16 units, effect `"full"`; settle schema is number only | Wrapper separately bounds settling to 0–5000, summary to 200 `char`s and validates leases/input waiting | Preserve both layers and errors; do not silently strengthen schema. |
| Envelope null | Public typed options reject null | Several wrapper `Option` fields accept null as absent; booleans and JS input-wait differ | No universal nullable/default rule. |

`expect` nested objects strip extras except arbitrary-property `wait`; its documented timeout bound is absent from numeric schema constraints. Preserve this.

### Public surfaces

| Surface | Inputs and aliases | Missing/null/extra/default/bounds | Authority/result |
| --- | --- | --- | --- |
| Production MCP | `macos_observe`, then `macos_set_value({observationId,elementId,text,…})`; full profile advertises set-value | Core rules above; neither `value` nor snake_case IDs are production aliases; extras strip | Preserve `{ok,data?,error?}` and existing action result. Dispatch does not prove value effect. Successor observation authorizes the next action. |
| Persistent JS | `app.setValue(indexOrRef,stringOrFiniteNumber,options?)`; `String(value)` becomes wire `text`; bridge `operation:"set_value"` | Missing/undefined/null/bool/object/array/BigInt/NaN/infinities fail. `0` and `-0` become `"0"`. Options omitted → `{}`; null/non-object/array and unknown options fail. No JS preflight text bound. Bridge core fields are required strings with unknown keys rejected after shared extraction. | `context.element` requires an observed element. Coordinate/visual/focused targets fail. Keep index identity refresh, qualified-ref checks, session binding, controlled dispatch and JS result shaping. |
| CLI | `mcu set APP TEXT --role/--title/--label/--description/--value … --json`; `set` → `set_value` | Exactly two positionals; missing/extra positionals and unknown/repeated flags are usage errors. Shell `null`/`123` are literal text. `""` is valid. `set` does not accept foreground or x/y flags. | Observe/select uniquely on the same connection; `--element` refused. Preserve `--value` as selector and exits 0 success, 1 error, 2 unreachable, 3 unknown, 64 usage. |
| Production batch | `macos_batch({app,observationId,steps:[{type:"set_value",elementId,text}],…})` | Public step requires `type`, rejects unknown keys, and allows only string text when present. Engine requires text, allows empty, bounds at 100,000 `char`s and rejects sibling-operation-only keys. 1–50 steps; outer extras strip. | Initial full observation and one lock; fresh predecessor successor per step. First refusal/uncertainty/intervention stops later steps. Screenshot-only authority cannot authorize batch. |
| Saved workflow | `do:"set_value"`, semantic target, string `value` or explicit secret parameter; resolved value → engine text | Non-secret missing/null/non-string value fails storage validation. String parameter defaults allowed; secret defaults forbidden. No blanket deny-unknown policy. Templates stay handwritten. Native text bound applies at execution. | Saved targets cannot contain session-local IDs. Resolve fresh authority per step. Secret parameters cannot bypass secure-target refusal. Preserve existing workflow reports/no replay. |
| Migration probe, development only | `mcu_rust_set_value({observation_id,element_id,text})` | Separate `RustSetValueParams` in `main.rs`; required strings, extras ignored, no schema length bound | Explicit probe environment; raw action result/error text. Not production public acceptance. |

Source anchors: engine `engine_types.inc.rs:195`, `native_actions.inc.rs:33`, `native_batch_validation.inc.rs:22,86`; server `production_validation.rs:5`, `production_actions.rs:57`, `js_native_actions.rs:61,213,309`; JS `native-actions.js:33`, `native.js:27,104`; CLI `arguments.rs:24`, `direct.rs:297`; workflows `storage.rs:199`, `actions.rs:199`.

### Pre-existing discrepancies, not silent pilot changes

1. **UTF-16 vs scalar count:** 50,001 emoji exceed MCP's limit but remain below native's limit. Preserve this boundary difference unless separately approved.
2. **Slider wording:** public prose mentions slider numbers; native set-value only accepts non-secure settable AXTextField/AXTextArea controls. A slider refusal is not support acceptance. Coordinator/C1 owns wording disposition.
3. **Focused batch target:** wire helper has a `target:"focused"` fallback, but set-value declaration keys exclude `target`. Do not claim focused set-value support from that helper alone.
4. **Probe-only E2E:** current `e2e/rust-set-value.ts` explicitly enables migration probes and calls snake_case `mcu_rust_set_value`; it does not certify public MCP/JS/CLI.
5. **JS refresh:** stale qualified-ref tests must not confuse supported numeric/index identity refresh with old snapshot authority.

## 3. Failure inventory, before implementation

1. Missing required fields gain defaults; null becomes empty/absent; empty text becomes invalid; whitespace/Unicode changes; MCP begins coercing numbers.
2. Production/probe casing is conflated; CLI `--value` changes from selector to replacement text.
3. Public stripping becomes rejection/pass-through; strict JS/batch begins accepting extras; optional null differences disappear.
4. UTF-16, scalar and byte lengths are confused at 100,000, including surrogate pairs and summary limits.
5. Shared options are dropped, generated as core fields, defaulted, or escape existing effect/settle/lease/wait validation.
6. JS accepts non-finite/non-primitive values, changes negative zero, or maps coordinates/visual/focused targets into elements.
7. Typed conversion bypasses public normalization, session authority, shared action handling, target validation, privacy, Stop/Pause, intervention, deadline or cancellation.
8. Secure/read-only/unsupported refusal consumes authority or changes a fixture; cross-session or stale IDs become usable.
9. Refused/dispatched/verified/unknown collapse; output failure causes redispatch; a batch/workflow continues after its failed step.
10. Workflow persists session-local IDs, silently empties missing secrets, or leaks replacement/secret values in telemetry/reports.
11. Generator ignores unsupported schema transforms/refinements, or the old catalog remains a second authored source.
12. Generation depends on time/absolute paths/filesystem order; check mode edits source; stale cleanup removes another owner's file.
13. Generated tests repeat generator bugs; probe/legacy results certify production; final state is mistaken for exact dispatch count.
14. Generator maintenance exceeds the duplication removed. Stop expansion if measurements fail to show simplification.

## 4. Independent fixture E2E scenarios

Handwritten expectations, never generated/imported from schema. Native Actions Fixture runs only in the existing VM. Retain before/after JSON and replies, distinct sentinels, unchanged focus and fresh authority after possible consumption. After uncertainty, observe without replay.

| Scenario | Independent stimulus and expected fixture result |
| --- | --- |
| Public happy paths | MCP, JS, CLI, batch and workflow set distinct strings including `Ω🙂`, whitespace/newline and empty text. Fixture `prefilled` and fresh AX readback equal the entire expected string. Secure field unchanged; fixture background. |
| JS value aliases | Finite `12.5`, `0`, `-0` yield literal `"12.5"`, `"0"`, `"0"`. Undefined/null/bool/object/array/BigInt/NaN/infinities fail without fixture change. |
| Requiredness/types | Independently omit/null each MCP core field; pass number/bool/object/array text; use `value` or probe casing instead. Assert refusal/no mutation. After known pre-dispatch structural refusal, original authority still permits one safe action. |
| Extra/default rules | MCP extra key and nested extra expectation keys strip; JS unknown/null options and batch unknown step keys fail. Characterize omitted vs null common options from the table. No generated defaults. |
| Bounds | IDs length 35/36/37 and element IDs 0/1/20/21 distinguish schema from stale/unknown authority. Invented valid-shaped IDs never imply an effect. Text 100,000/100,001 ASCII and 50,000/50,001 emoji cover counting differences. Read back full accepted content. |
| CLI grammar/selectors | Missing/extra text, unknown flag, foreground/element flags, unmatched/ambiguous selectors produce no change and expected exit. `--` permits dash-leading text. Literal `null`/`123` and empty text retain string semantics. |
| Secure/unsupported | Secret-field attempt on each public surface returns secure refusal, no cleartext in output/trace, `secureUnchanged:true`, and no plain-field change. Refuse non-text/non-settable controls. Where session semantics permit, prove known pre-dispatch refusal retained authority using one safe action. |
| Stale/cross-session | Retire a successful authority; attempt old qualified ref/observation and cross-session authority; fixture stays unchanged. Do not forbid supported JS index refresh. Never replay uncertain results. |
| Batch/workflow | Known successful prefix, then secure refusal, then later sentinel. Only successful prefix lands; refused/later sentinels absent. Preserve per-step delivery and `not_executed`; no replay. Focused-target discrepancy is separately characterized. |
| Stop/cancel/deadline | Use existing deterministic suite hooks before dispatch: no fixture change. If interrupted after dispatch, preserve dispatched/unknown, observe once, and leave later steps unexecuted. Do not invent timing-only acceptance or host hooks. |
| Privacy/output failure | Preserve trace checks excluding replacement/refused secret. Use an existing deterministic output-failure hook if available; observe after failure without replay. Without counter/hook, exact dispatch count remains unproven. |

Fixture fields: `prefilled`, `secureUnchanged`, `active`. Preserve existing secure/success/stale/trace assertions. **Idempotent final state cannot prove one AXSetValue dispatch.** Counter instrumentation needs explicit coordinator scope extension.

Retain `artifacts/rust-set-value-<run>/result.json`, private transcripts/snapshots, schemas/hashes/drift, source/build IDs, exits and reproduction steps. Write failure evidence via `finally`. Immutable VM session report is the index.

Suite route: `scripts/vm-e2e-suites.ts:100`. Cover `protocol`, `native-actions`, `runtime`, `cli`, `batch`, `workflows`, `rust-workflows`, `target-stop`. Verify production routing in product-entrypoints/manifests; label probe coverage.

## 5. Exact implementation paths and dependencies

### Reserved C4 files

- `crates/mcu-engine/src/engine_types.inc.rs`: include generated SetValueOptions.
- `crates/mcu-engine/src/service_protocol.inc.rs`: retain typed variant/response; edit only if required.
- `crates/mcu-server/src/production_actions.rs`: typed set-value adapter.
- `crates/mcu-server/src/js_native_actions.rs`: strict generated peer/conversion and typed wrapper; preserve shared extraction, take_observation and controlled dispatch/results.
- `crates/mcu-js/src/native-actions.js`: unchanged; codegen offers no maintained definition to remove.
- `crates/mcu-cli/src/direct.rs`: typed set request after selection; other commands untouched.
- `e2e/rust-set-value.ts`: public scenarios/failure artifacts; probe assertions retained.

### Approved new C4 files

| Exact path | Purpose |
| --- | --- |
| `contracts/operations/set-value.v1.json` | Sole authored existing Tool/JSON Schema record moved from catalog-3. |
| `scripts/generate-set-value-contract.ts` | Narrow deterministic generator; `--write` and non-mutating `--check`. |
| `crates/mcu-engine/src/set_value_contract.inc.rs` | Generated SetValueOptions, core field/limit constants and mechanical helpers; no policy. |
| `crates/mcu-server/src/set_value_contract.inc.rs` | Generated strict bridge peer and lossless engine conversion; no unsupported serde flatten/deny combination. |
| `crates/mcu-server/src/set-value-tool.generated.json` | Generated embedded Tool record, never another editable source. |
| `e2e/rust-set-value-public.ts` | Approved private production-surface helper, imported by existing suite. |

Rust includes and JS marker stay in reserved files; no new crate-root/manifest dependency.

### Coordinator-owned shared patches (not applied by C4)

Exact patches and source snapshots: /tmp/mcu-c4-wave1-20261101/shared/; README.md gives application order.

| Patches | Owning files and invariant |
| --- | --- |
| 01/02 | catalog-3.json / production_catalog.rs: remove old record and embed generated Tool once at the same position/profile. |
| 03/04 | native_actions.inc.rs / native_batch_validation.inc.rs: use generated constant, retaining scalar counting and error behavior. |
| 05 | package.json: write/check scripts; drift before source checks/build. |
| 06 | saved_workflow/actions.rs: typed request, preserving value alias/errors. |
| 07/08 | service_native_batch_helpers.inc.rs / service_native_batch.inc.rs: narrow typed set-value path; other decoding, authority, Stop/results and focused refusal unchanged. |

Only production.rs was transferred and edited. Probe main.rs/tools.inc.rs, C1 files, manifests and suite routing are untouched. No engine schemars dependency is added. Coordinate C1 descriptions through the sole Tool source.

## 6. Determinism, accounting and rollback

Generate only this operation's three required strings; copy nested schemas. Fail on duplicate/missing operation, unsupported type/refinement/ref, missing/nullable/unexpected required fields or invalid limits. Semantics stay handwritten.

Outputs use stable order/LF and Rust headers with source/generator hashes/version; JSON remains the unchanged Tool. One output inventory; no JS generated region. `--check` renders to temp without repository writes. Retirement requires a declared exact prior digest. Determinism/drift scenarios are pending the freeze; they do not establish runtime acceptance.

After shared integration, catalog/engine/bridge declarations become **one authored contract and two generated Rust peers**. Adapters remain explicit. Probe, legacy and E2E types remain separately authored; native/batch constants are integration-pending.

Measure authored definitions, generated/handwritten/generator size, adapter decisions, schema/output bytes and artifact count. Expect unchanged schema/output/hot-path behavior and no new process/dependency. Expansion requires measured simplification and public fixture evidence.

Rollback source/generator/consumers/registration together, restoring prior catalog/types without duplicates. Stable wire/policy requires no migration/clone/replay. Preserve evidence and probe tests.

## 7. Code-ready handoff and pending gates

Review artifacts: /tmp/mcu-c4-wave1-20261101/. Shared README orders patches 01–08. 07/08 additionally touch service_native_batch.inc.rs; review before applying. C4 edited no shared file beyond transferred production.rs.

Owned diff/hashes: owned.diff / owned-hashes.txt. generation-write.log records exit 0. Check/format/build/E2E commands remain held. Regenerate after generator formatting to refresh identity headers.

Before formatting: generator 160 lines / 8,623 bytes; source Tool 3,832; generated engine 633, bridge 849, Tool 2,377 bytes. Three authored production declarations become one source/two generated peers after integration. Generator overhead is substantial; no expansion or maintenance-savings acceptance follows from these counts.

Lost-reply coverage reuses dropMutationReply unchanged: one observed engine request named set_value, one dropped genuine reply, CLI exit 3, independent fixture effect and fresh read; no client redispatch. This is not an AX-call count. Deterministic pre-dispatch Stop/cancellation and native setter count remain pending. fixture-hook-proposal.md specifies the exact fixture file, revalidation gate and required engine-side cancellation acknowledgement; no hook was added.

Next: review patches, freeze owners, format below 20 KB/file, regenerate, run drift/guarded build/static gates and selected VM suites. Preserve documented compatibility differences; review source/tests before acceptance.

**Code ready; generation --write only. Compilation, lint/format, drift verification and VM/release acceptance remain pending.** No benchmark spend or native UI verification is claimed.
