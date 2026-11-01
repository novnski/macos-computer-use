# Simplicity first implementation work packages

Use with the [execution plan](SIMPLICITY-FIRST-EXECUTION-PLAN.md) and [release gates](SIMPLICITY-FIRST-RELEASE-GATES.md). These packages establish the patterns for the remaining Rust features. Each begins with failure cases and independent E2E scenarios, followed by implementation, focused VM verification and a recoverable commit.

The original [five briefs](COMPLEXITY-REDUCTION-IMPLEMENTATION-BRIEF.md) describe the TypeScript/Swift baseline at `c7bb87d2`. Rust paths refer to the preserved `181f09d3` candidate; recheck ownership and reuse existing stores/contracts.

## C4 Establish one operation contract first

**Purpose:** prevent new features from introducing the same fields, defaults and limits independently in MCP, JavaScript, CLI, workflows and native parsing. This pilot comes first because the other reductions and incoming feature patches need a stable boundary.

**References:** [original contract brief](complexity-reduction/04-shared-operation-contract.md). Rust starting points are `crates/mcu-engine/src/service_protocol.inc.rs`, server production adapters, `mcu-js`, `mcu-cli` and the existing protocol crate. TypeScript/Zod and Swift definitions remain compatibility references.

### Work sequence

1. Inventory set-value across every supported public interface. Record wire names, aliases, required/optional/null distinctions, defaults, bounds, extra-field handling, output formats and error/delivery states.
2. Choose one existing supported contract source. Move ownership rather than copying the old schema and maintaining both. Keep a minimal operation record with stable ID/version, fields and named semantic checks.
3. Generate only mechanical types, encoders/decoders, structural validation, registration and documentation tables. Keep fresh target validation, secure fields, permission/foreground policy, cancellation and native execution handwritten in their existing owners.
4. Use thin explicit adapters for intentional API differences. Remove JSON serialize/parse conversions that merely move typed data within one process.
5. Make generation deterministic: sorted output, source/generator identity, no timestamps, explicit stale-file removal and a drift command that compares temporary output without rewriting CI's checkout.
6. Exercise the pilot through public MCP, JavaScript and CLI paths and relevant workflow/batch use. Keep E2E expected outcomes independently authored.
7. Count independently maintained definitions, handwritten adapter decisions, generated code and generator maintenance. If the pilot only relocates duplication or adds more infrastructure than it removes, simplify it before expansion.
8. Apply the accepted pattern to each newly integrated operation. Migrate other existing operations when their adapters are touched or measured duplication warrants it; do not make broad code generation a prerequisite for every unrelated fix.

### Failures to specify before coding

Missing versus null becomes equivalent; numeric ranges/defaults change; aliases disappear; a Zod refinement is omitted; extra fields silently change treatment; generated validation substitutes for authority; generation is nondeterministic; one generator bug also generates the test oracle; refused/dispatched/verified/unknown outcomes collapse.

Unsupported schema transforms must fail generation or remain explicit handwritten checks. Do not silently weaken them.

### Acceptance and evidence

Use `protocol`, `native-actions`, `runtime`, `cli`, `rust-set-value` and applicable workflow/Stop suites, after confirming suite registration and production routing. Cover valid calls, missing/null/extra/invalid inputs, stale references, secure fields, Stop/cancellation and actual fixture readback.

Keep before/after schemas, interface compatibility table, generated hashes/drift result, fixture transcript and counts of definitions/adapter decisions. Accept when one authoritative field/default definition replaces multiple definitions without changing behavior or adding another competing schema.

Rollback the pilot and generated consumers together, preserving the wire format.

## C1 Load only the documentation needed for the task

**Purpose:** reduce initial prompt content while preserving discoverability and recovery. Shorter documentation must not create more failed calls and discovery turns.

**References:** [original documentation brief](complexity-reduction/01-scoped-api-documentation.md). Rust starting points: `crates/mcu-server/src/native_documentation.rs`, production catalog and runtime/session owners, plus the existing `mcu-js` documentation emission path.

### Work sequence

1. Map every documented public method and mandatory safety rule to a bootstrap or topic. Use stable topics such as native, images, browser, waits, system, workflows and scripts. Keep this map with the catalog contract.
2. Compose a compact bootstrap containing initialization, one observe/action example, help discovery and mandatory uncertainty/freshness/privacy rules. Do not automatically attach all feature documentation.
3. Add a deterministic read-only help entrypoint, provisionally `cua.help()` and `cua.help(topic)`. It works without app launch, browser creation or a permission request.
4. Build the full guide from the same topic registry and preserve `cua.rewriteDocumentation()` as explicit recovery. Do not maintain a second prose copy.
5. Track automatic emission per session/evaluator generation. Explicit help always responds; reset clears automatic emission state. Preserve bindings across ordinary turn end according to the existing lifecycle.
6. Tag internal documentation output with topic/version metadata, avoiding string equality against an enormous guide. Preserve failed-cell withholding/recovery and the existing bounded output contract.
7. Add byte accounting to the catalog/documentation checks. Initial design budgets are 6 KB for bootstrap and 8 KB per ordinary topic; split oversized topics rather than truncate mandatory instructions. Keep the existing 24 KiB cell text ceiling and provide bounded continuation if full-guide recovery exceeds it.
8. Keep the default tool profile unchanged. Offer JavaScript-only where supported; changing the default is a separate decision based on task results.

### Failures to specify before coding

A method becomes undiscoverable; safety guidance disappears; help starts an app; unknown topics return misleading guidance; one session suppresses another's help; failed initialization loses documentation; reset repeats uncontrolled output; full-guide recovery conflicts with the output limit.

### Acceptance and evidence

Use `runtime`, `perception`, `rust-js` and direct/gateway public-path coverage. Cover first entry, repeated explicit help, unknown topics, failed cells, reset, two sessions, turn end and complete guide recovery. Include representative native, browser and workflow tasks.

Keep topic coverage, actual emission order, bootstrap/topic bytes, call transcript and final fixture effects. Accept complete discoverability and lower initial documentation bytes without changing capabilities. During paid comparison, measure total task tokens, calls, failures, completion and cost; schema/documentation bytes alone cannot establish billed savings.

Rollback restores automatic full-guide emission from the same registry.

## C2 Preserve binary captures until the output boundary

**Purpose:** remove repeated image encoding, decoding and copies from internal transport while keeping privacy, geometry, output lifetime and action authority correct.

**References:** [original capture brief](complexity-reduction/02-binary-capture-artifacts.md). Rust starting points: engine capture/session ownership, `crates/mcu-server/src/production_images.rs`, gateway shaping and `mcu-js` image output.

### Work sequence

1. Trace one screenshot and one action-result image from capture to direct MCP, gateway file output and JavaScript bytes. Record actual conversion sites. Reuse existing image/artifact ownership where available.
2. Extend the existing store, or introduce one minimal store only if none fits, for immutable encoded PNG/JPEG bytes after redaction. Metadata includes opaque ID, owner, MIME, size, dimensions, capture identity, crop/coordinate transform and expiry.
3. Keep image data access separate from action authority. Reading an artifact cannot renew a consumed snapshot, authorize a display click or bypass intervention.
4. Start with private immutable files, not a new general streaming protocol. Create exclusively under an owned 0700 directory with 0600 files, validate file identity and reject caller-controlled paths/symlinks.
5. Bound per-session/global bytes and count; reserve capacity before publication. Publish only complete verified data. Pin active readers, reject new reads after expiry, then unlink when readers release. Preserve public returned-file lifetime separately from internal handles.
6. Negotiate artifact support across real process boundaries. Mixed-version peers retain the documented inline fallback. An output failure after dispatch must preserve the recorded action outcome and never trigger redispatch.
7. Native screenshot first, with inline and file output adapters and JavaScript byte access. Inline MCP encodes once at its final boundary; file output reuses or safely materializes verified bytes.
8. After this gate, convert action screenshots, paired observations, crops/zooms, batches, browser screenshots and UI thumbnails/previews as their owning features integrate. Keep each provider's authority rules; do not route video through a still-image abstraction.
9. Remove redundant conversions only after all applicable consumers pass. Record disk overhead as well as serialization savings.

### Failures to specify before coding

Cross-session read, arbitrary path resolution, symlink substitution, incomplete publication, wrong MIME/dimensions, expiry during read, crash leaks, unbounded retention, stale privacy policy exposure, geometry mismatch, authority renewal and image-output failure reported as an undispatched action.

Define whether a policy change invalidates previously readable internal artifacts, and preserve that behavior through caches and previews. Do not let a thumbnail bypass capture privacy.

### Acceptance and evidence

Use `rust-capture`, `rust-js-images`, `perception`, `coherence`, `capture-privacy`, `marks`, `runtime` and gateway coverage as touched. Cover PNG/JPEG, byte APIs, inline/file, crop/resize, VM-supported geometry, secure fields, quotas, expiry, reset/disconnect/crash, privacy changes and two independent sessions.

Compare the same encoded artifact through both adapters by hash and dimensions; two separately captured frames are not a byte-equivalence test. Inject an image-delivery failure after a fixture action and assert exactly one action effect.

Retain descriptors, hashes, output decode checks, privacy-safe screenshots, ownership/lifetime outcomes, storage high-water marks, conversion counts, IPC bytes and final fixture state. Approved performance runs measure capture/output latency and peak memory. Accept semantic equivalence, bounded cleanup and eliminated redundant conversions; do not assume file I/O is free.

Rollback by disabling descriptor negotiation at the boundary. Retain old dispatched outcomes and do not shorten existing public file lifetimes.

## C3 Filter search results before transport

**Purpose:** avoid transporting a full accessibility tree when the caller wants a few matches. The first slice reduces serialization and downstream work; it does not claim faster AX traversal.

**References:** [original search brief](complexity-reduction/03-native-search-projection.md). Rust starting points: engine observation/traversal and `crates/mcu-server/src/production_perception.rs`. Verify where `macos_find` currently filters before moving it.

### Work sequence

1. Freeze public query behavior: role/text/title/value matching, Unicode and case rules, ordering, duplicates, empty queries, limits, count semantics, redaction and truncation.
2. Reuse the native traversal result and target-registration owner. Keep traversal budgets independent of the number of returned matches.
3. Add native projection before serialization, using the same bounded traversal and observation lifetime. Return matches plus searched/total/truncation/observation metadata.
4. Preserve exact counts within the existing traversal contract. A 20-result output cap must not stop traversal early if total count semantics require continued scanning. Count nonmatching visited nodes toward limits.
5. Route the public call through native projection when supported. Keep older-peer fallback only at the negotiated compatibility boundary.
6. Compare results and exercise returned target IDs through real actions. Then remove redundant tree copies from the optimized path.
7. Consider selective AX attribute reads only after projection passes and measurements identify attribute cost. Keep persistent caches and browser selector changes out of this delivery; neither is required for projection.

### Failures to specify before coding

Output cap hides ambiguity or changes total; nonmatches escape traversal limits; Unicode differs between languages; fields/parents/order change; target refs are unusable; secure values leak; deadline exhaustion is labeled complete; filtering or caching bypasses fresh observation after intervention.

### Acceptance and evidence

Use `perception`, `rust-perception`, `native`, `blockers`, `intervention` and read-budget suites. Include dense trees, repeated labels, multiple windows, Unicode, secure fields, slow AX nodes, truncation and successful action/readback on a returned control.

Compare semantic target identity, fields, order, counts and refusal outcomes from equivalent independently reset fixture states; observation IDs/timestamps may differ. Retain normalized before/after JSON, actual target-action results, traversal counters and serialized byte counts.

Accept result/authority equivalence and lower large-tree IPC payload. Report p50/p95 separately if measured. Roll back routing without changing the public query contract.

## C5 Simplify the shipped artifact graph

**Purpose:** stop shipping duplicate runtime code and ensure every necessary artifact is packaged. Resolve applicability early; do not optimize six Node entrypoints that the Rust product will remove.

**References:** [original packaging brief](complexity-reduction/05-shared-runtime-chunks.md). Owners: build/release scripts, Rust app packaging, npm/CLI wrappers, gateway entrypoints and artifact/VM receipts.

### Work sequence

1. List actual intended shipped files and processes. Classify Rust binaries, helper executables, extension assets, embedded evaluator scripts, external Node bundles, dependencies and dev-only fixtures.
2. If no relevant external JavaScript runtime remains, record shared Node chunks as unnecessary. Remove those entrypoints/dependencies from the final packaging graph after replacement acceptance. Still use complete manifest-driven packaging.
3. If substantial JavaScript duplication remains in supported shipped entrypoints, measure its size first. Pilot ESM splitting with stable entrypoint names, unchanged external dependencies and a clean staging generation.
4. Generate the complete runtime manifest from build outputs: paths, entrypoint roles, sizes, hashes, assets and source/build identity. Validate paths stay inside staging. Include the applicable native/extension manifests in the final package receipt.
5. Audit `import.meta.url`, relative resources, worker spawn paths, executable modes and module side effects. Update every fixed file list in release/npm packaging, VM sync and provenance.
6. Promote complete package generations atomically and preserve existing signing order and signed-main-executable receipt treatment. Verify all packaged content without attempting an impossible self-embedded final executable hash.
7. Exercise packaged entrypoints in the VM with checkout resolution unavailable; move the package and test clean install, upgrade and rollback.
8. Keep minification, dependency upgrades and process merging separate.

### Failures to specify before coding

Missing chunk/asset, incorrect resource roots, checkout dependency leakage, changed initialization order, lost executable mode, stale files, mixed package generations, unsigned/unattributed output and cold-start regression from extra module loads.

### Acceptance and evidence

Use `universal`, `runtime`, gateway, `cli`, `doctor`, installers, browser-host/transport and native coverage as applicable. Launch every shipped entrypoint, exercise evaluator reset, gateway reconnect and browser transport. Use a separate intentionally incomplete test package to verify clear failure; do not modify the signed release candidate.

Keep per-component raw/compressed bytes, manifest/hashes, runtime import audit, signature results, entrypoint smoke results and before/after startup distributions. If splitting is applicable, retain it only when duplication shrinks without violating existing startup budgets. Otherwise record the measured rejected experiment or verified nonapplicability.

Rollback the complete package generation. Do not retain permanent competing packagers.

## Rules for every remaining feature

Before integrating a saved feature patch or writing a new one, answer these in its review:

| Question | Required evidence |
| --- | --- |
| Does this add another owner for an existing responsibility? | Capability map identifies one behavior owner and explicit adapters |
| Are types/defaults/limits defined repeatedly? | Canonical contract or documented intentional boundary difference |
| Does it add automatic prompt content? | Topic registration, byte budget and emission-lifecycle coverage |
| Do image bytes enter internal JSON unnecessarily? | Artifact path or measured, bounded exception |
| Does it ship a full tree when projection suffices? | Result/authority contract and payload accounting |
| Does it start or retain a process? | Need, lazy-start trigger, ownership, Stop/cancel/crash cleanup and process census |
| Are waits, work and storage bounded? | Deadline propagation, admission limits and resource-release evidence |
| Does it preserve uncertainty and intervention semantics? | Independent refusal/dispatched/unknown outcome scenarios |
| Is it fast and responsive in the real UI? | Effect/readback, queue/settle timings and applicable frame/wakeup evidence |
| Can it be removed or rolled back safely? | Small commit boundary and complete artifact/config recovery |

Each feature package must declare its expected schema/output bytes, hot-path work, process impact and artifact retention before coding. Prefer existing limits; new numerical limits must be written into the contract before acceptance. Do not label a regression acceptable after seeing its result.

Measure ordinary task cost across tools, documentation, observations, images and retries. Apply sensible output bounds and explicit continuation without hiding truncation, ambiguity, errors or mandatory instructions.

## Optional experiments kept outside release completion

Reduced AX attribute reads, incremental AX caches, generic binary streaming, broad contract generation, a new default tool profile, speculative lazy imports and runtime minification require separate evidence. They are not necessary to finish these five scoped reductions. Promote an experiment only for a measured bottleneck and a concrete scope.

Migration parity, signed distribution and existing performance gates remain required. Report accepted reductions, deferred experiments and inapplicable proposals separately.
