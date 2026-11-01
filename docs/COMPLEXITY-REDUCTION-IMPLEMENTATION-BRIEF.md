# macOS Computer Use Complexity Reduction Implementation Brief

Prepared 1 November 2026 against `main` at `c7bb87d2` in `/Volumes/iulianT7/macos-computer-use`.

These five proposals reduce the cost of describing, transporting, implementing, and packaging the existing capabilities. They are implementation plans, not changes already shipped. Each can be assigned to a future session independently, subject to the dependencies below.

The best starting points are scoped API documentation and image transport. Search projection is a useful next step. Contract generation has the widest maintenance implications and should begin with a narrow pilot. Shared JavaScript chunks are a separate packaging experiment whose value depends on measured duplication.

## Baseline and scope

At this source revision, production builds use the TypeScript MCP runtime and Swift worker. Rust migration candidates are also built and tested. Verify the current production entrypoint before implementing: a future Rust cutover changes file ownership and may make the JavaScript packaging proposal unnecessary for the shipped product.

The existing on-disk universal Rust app examined in the original review came from `151d1298`, not `c7bb87d2`. Its approximately 81 MiB size is excluded from this plan's current-source bundle baseline. Build artifacts must be matched to their source before drawing size or performance conclusions.

The safe catalog check on `c7bb87d2` returned these rounded values:

| Profile | Tools | Whole catalog | Model-facing schemas |
| --- | ---: | ---: | ---: |
| Default and core | 18 | 44.8 KB | 36.2 KB |
| Full | 42 | 95.0 KB | 72.8 KB |
| JavaScript only | 3 | 1.9 KB | 1.5 KB |

Reproduce with `bun scripts/check-tool-budget.ts`. It performs catalog discovery without starting the native worker. The approximately 96% reduction from core to JavaScript only is a reduction in model-facing schema bytes. Total task tokens also include documentation, generated code, observations, images, failures, and additional turns. Provider caching and tokenization affect billed usage.

### Requirements shared by all five proposals

- Preserve the public capabilities, option meanings, defaults, output distinctions, cancellation, and error outcomes. Additive internal protocols may negotiate new behavior while retaining existing clients.
- Preserve fresh target validation, one-use action authority, Stop, intervention handling, redaction, and the rule that uncertain actions are never automatically replayed.
- Keep the native fixture as the behavioral oracle. Define failure cases and E2E scenarios before implementation. Do not add unit tests.
- Keep existing independent processes where they provide permission, lifecycle, or fault isolation. Reuse code or artifacts without making unrelated sessions share mutable authority.
- Choose one bounded proposal or slice per session. A request to read this brief does not authorize implementation, deployment, publication, or running paid benchmarks.
- Keep implementation and runtime dependencies independent of Codex, ChatGPT, and other proprietary client internals.

| Proposal | Primary benefit | Relative scope | Smallest useful delivery |
| --- | --- | --- | --- |
| 1 Scoped API documentation | Fewer prompt tokens and irrelevant instructions | Small to medium | Compact bootstrap plus explicit topic help |
| 2 Binary capture artifacts | Fewer copies, encodings, and large JSON messages | Medium to large | Negotiated artifact transport for one screenshot path |
| 3 Native search projection | Smaller IPC messages and less downstream work | Medium | Same native traversal, filtered wire result |
| 4 One operation contract | Less drift and handwritten adapter code | Large overall | One operation with generated mechanical bindings |
| 5 Shared runtime chunks | Less duplicated shipped JavaScript | Small to medium | Shared chunks plus complete package manifest |

## Detailed implementation plans

- [Proposal 1 Load API documentation on demand](complexity-reduction/01-scoped-api-documentation.md)
- [Proposal 2 Keep capture data binary until the final client boundary](complexity-reduction/02-binary-capture-artifacts.md)
- [Proposal 3 Execute search projection inside the native worker](complexity-reduction/03-native-search-projection.md)
- [Proposal 4 Derive interfaces from one operation contract](complexity-reduction/04-shared-operation-contract.md)
- [Proposal 5 Share common JavaScript between packaged entrypoints](complexity-reduction/05-shared-runtime-chunks.md)

Each linked plan contains the current implementation, proposed architecture, implementation stages, source owners, failure inventory, E2E acceptance, measurement strategy, first delivery, and rollback.

## Verification workflow for future implementation sessions

Read the current [AGENTS.md](../AGENTS.md), [reusable VM guide](features/reusable-vm.md), and [Rust cache policy](features/rust-build-cache.md). Current repository instructions override examples below if they change. Suite names are defined in [scripts/vm-e2e-suites.ts](../scripts/vm-e2e-suites.ts).

1. Check the branch, commit, working tree, and production entrypoint. Preserve unrelated changes and artifacts. Recheck the source map for the selected proposal.
2. Choose one slice and write its failure inventory and native-fixture E2E scenarios before changing implementation. Propose the short plan required for architecture changes or edits spanning more than five files.
3. Use the project build/check tooling. In a Rust edit loop use `python3 scripts/cargo.py check --locked -p <changed-crate>`; retain the build guard and private targets. Required source validation includes `bun run check`, `bun run build`, and applicable Rust checks.
4. Run functional E2Es only through the existing VM workflow. For example, proposal 1 can begin with `bun run vm run 27 vm-workflow native runtime perception`; proposal 3 can begin with `bun run vm run 27 vm-workflow native perception blockers intervention`. Expand only for changed behavior and required acceptance.
5. The VM workflow performs host checks/build before boot and executes `bun run e2e` through the `native` suite in the guest. Do not run fixtures, E2Es, `install:local`, permission prompts, or application activation on the host.
6. Keep one VM per supported macOS version and only one running. Use the existing macOS 27 guest for ordinary E2Es. Leave every VM stopped. Chrome launches require `--use-mock-keychain --password-store=basic`; keep host VPN/security settings unchanged.
7. Run performance or agent benchmark lanes only when explicitly requested with a cost cap and the required approval. Performance hypotheses in this brief are not benchmark authorization. Ordinary E2Es can retain diagnostic counters without claiming statistical speedups.
8. Preserve a repeatable evidence bundle and report the exact tested scope. Permission-blocked UI verification is blocked, not passed. Do not replay uncertain input to complete a report.

### Evidence bundle

Use the existing VM session report as the primary record and add proposal-specific artifacts beneath its established evidence location. Suggested contents:

```text
source-and-build.json     commit, dirty state, source hash, build identity
environment.json          macOS, architecture, toolchain, relevant configuration
selected-suites.json      exact suites and outcomes
scenario-results.json     assertions and native fixture readback
interface-before.json     applicable catalog or wire contract
interface-after.json      applicable catalog or wire contract
metrics.json              bytes/counters; approved performance results if run
artifacts.json            artifact paths, hashes, ownership and expiry evidence
reproduce.md              commands, prerequisites, and expected results
```

Redact user data and never retain secrets, secure-field values, or arbitrary typed content. Use deterministic fixture content for screenshots and transcripts. Do not overwrite earlier evidence or compare different architectures as if they were the same candidate.

## Sequencing and coordination

Proposal 1 can proceed independently. Proposal 2 touches the image bridge and result shaping; keep it separate from proposal 3's observation traversal work initially. Proposal 3 should prove projection before changing how much state is collected. Proposal 4 should pilot one mature operation after its intended semantics are clear; avoid simultaneously generating a contract and redesigning that operation. Proposal 5 changes packaging and should verify the final entrypoint set for the current production architecture.

No new agent, chat, worktree, benchmark, commit, push, or release is implied by this brief. Future sessions should follow the user's selected scope and current authorization.

## Copyable prompts for future sessions

Use the common context followed by the prompt for one selected proposal. If attaching only an excerpt, include the baseline, shared requirements, selected proposal, and verification workflow.

### Common context

```text
Repository: /Volumes/iulianT7/macos-computer-use
Read AGENTS.md and docs/COMPLEXITY-REDUCTION-IMPLEMENTATION-BRIEF.md.
The brief was prepared at c7bb87d2 on 1 November 2026; verify the current
production runtime and source ownership before implementing.
Work only on the proposal selected below. Preserve every existing capability
and unrelated work. Write failure cases and native-fixture E2E scenarios first.
Use the repository build/check commands and reusable VM workflow; never run
E2Es or activate apps on the host. Do not add unit tests or delegate.
Do not push, publish, or run benchmarks without the required authorization.
Deliver the implementation, exact verification scope, repeatable artifacts,
remaining limitations, and measured improvements only where supported.
```

### Proposal 1 prompt

```text
Implement proposal 1's first slice: topic-based API documentation, a compact
bootstrap, explicit help, and full-guide recovery. Preserve the default tool
profile. Cover first use, failed cells, reset, and session isolation through
runtime/perception E2Es. Retain catalog and documentation byte measurements.
```

### Proposal 2 prompt

```text
Implement proposal 2's first slice: negotiated session-owned capture artifacts
for ordinary native screenshots, consumed by inline and file output adapters.
Preserve public image APIs, privacy, geometry, authority, and file lifetimes.
Keep mixed-version inline fallback. Cover byte equivalence, expiry, ownership,
resize, and output failure without replaying actions. Defer video and broad
browser migration. Use only authorized functional verification initially.
```

### Proposal 3 prompt

```text
Implement proposal 3's first slice: native search filtering with the existing
bounded traversal and observation registration. Preserve macos_find matching,
counts, order, truncation, and action validity. Keep the current TypeScript
filter as a mixed-version fallback. Prove result equivalence and lower IPC
payloads. Defer incremental caches and reduced AX attribute reads.
```

### Proposal 4 prompt

```text
Implement a one-operation pilot for proposal 4. Inventory setting a value
across the public interfaces and current native implementation, then use one
wire contract to generate mechanical bindings. Preserve explicit semantic
validation and public defaults/errors. Keep independent E2E expectations and
deterministic generation checks. Expand only after reporting the pilot's
actual reduction in independently maintained definitions and adapters.
```

### Proposal 5 prompt

```text
Implement proposal 5 only if JavaScript remains part of the shipped runtime:
shared chunks for the existing entrypoints, a complete generated artifact
manifest, and packaging of every runtime dependency file. Preserve stable
entrypoint names, worker isolation, signing, and source provenance. Verify
packaged entrypoints in the existing VM without checkout resolution. Keep
minification, dependency upgrades, and runtime migration outside this slice.
```
