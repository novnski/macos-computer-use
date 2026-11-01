# Proposal 1 Load API documentation on demand

Prepared 1 November 2026 against `main` at `c7bb87d2`. This is a proposed implementation plan. Verify the current production runtime and file ownership before starting.

Read the [overview and shared verification workflow](../COMPLEXITY-REDUCTION-IMPLEMENTATION-BRIEF.md) alongside this proposal. Preserve all capabilities and unrelated work; write failure cases and native-fixture E2E scenarios before implementation. Run E2Es only in the existing VM workflow, add no unit tests, and do not replay uncertain actions. Benchmarks require the authorization and cost cap described in the overview.


## Existing behavior and opportunity

[src/perception.ts](../../src/perception.ts) defines `core`, `full`, and `js-only` tool profiles. The JavaScript profile already exposes `js`, `js_reset`, and `turn_ended`, while capabilities remain reachable through the `cua` API.

[src/cua.ts](../../src/cua.ts) builds one large `documentation` string. It includes basic native actions and interpolates topology, system UI, waits, recording, activity, workflows, teaching, and structured actions. The `documented` state controls initial emission. [src/repl-worker.ts](../../src/repl-worker.ts) separately handles documentation after reset and after failed cells.

A small tool catalog therefore still leads to broad documentation entering the conversation. A task that only changes one field does not need the complete workflows or recording guide.

## Proposed design

Keep a small bootstrap guide that explains session initialization, observation, one ordinary action, how to request help, and the mandatory uncertainty and safety rules. Place the rest in a finite registry of documentation topics.

Start with deterministic topic IDs such as `native`, `images`, `browser`, `waits`, `system`, `workflows`, and `scripts`. Avoid introducing an embedding service or a model call to discover documentation. A short topic index is sufficient initially.

Illustrative new API, subject to naming review:

```ts
await cua.help();                  // Topic index and short descriptions
await cua.help("images");          // Image, crop, OCR, and coordinate contracts
await cua.help("workflows");       // Recording, replay, and teaching contracts
```

Preserve `cua.rewriteDocumentation()` as an explicit way to recover the full guide. Topic help must be callable without opening an app, creating a browser tab, or requesting permissions. Existing entrypoint rules must explicitly allow this read-only help path if they otherwise restrict the first call.

Documentation records should have a stable topic ID, version, public methods, and text. Track automatic emission per evaluator generation. An explicit help request should always answer, even if the topic was shown earlier. `turn_ended` should follow existing binding lifetime semantics; `js_reset` starts a new documentation generation.

## Implementation sequence

1. Inventory every method and safety instruction in the current full guide. Assign each to the bootstrap or one topic. Record the mapping so no capability becomes undiscoverable.
2. Extract topic strings into a small documentation module. Compose the existing full guide from the same records, preventing two independently maintained copies.
3. Add the help facade and a compact bootstrap. Keep optional topic selection explicit initially; automatically emit at most the topic directly associated with a selected surface when useful.
4. Update `src/repl-worker.ts` to recognize documentation by structured internal metadata such as `{kind: "documentation", topic, version}` rather than equality with one large string. Preserve its withholding and recovery behavior for failed cells.
5. Extend the catalog budget check with documentation byte accounting. Suggested starting budgets for review are 6 KB for the bootstrap and 8 KB per ordinary topic; larger topics can be split. These are proposed caps, not observed sizes.
6. Document opting into `js-only` for clients able to use persistent JavaScript. Keep the current default until task-level evidence supports a separate default-change decision.

Likely owners: `src/cua.ts`, `src/repl-worker.ts`, the modules exporting topic documentation, `src/perception.ts`, `scripts/check-tool-budget.ts`, and `e2e/runtime.ts` / `e2e/perception.ts`.

## Failure cases to capture before coding

- A capability disappears from both the bootstrap index and the topic registry.
- A shortened guide omits stale-reference, foreground, secure-field, or uncertain-outcome rules.
- Failed cells lose documentation permanently, or repeatedly re-emit the entire guide.
- One session's topic history suppresses help in another session.
- Reset preserves stale documentation state or causes uncontrolled repetition.
- Unknown topics silently return unrelated instructions instead of a useful topic list.
- A JavaScript-only client needs more discovery turns or produces more errors, eliminating the schema savings.

## E2E acceptance and evidence

Extend `runtime` and `perception`. Exercise first entry, explicit help, repeated help, two independent sessions, failed initialization, reset, and full-guide recovery. Run representative native, browser, and workflow tasks using the public interfaces and real fixtures. Include direct and gateway clients where their output differs.

Retain the actual catalog, emitted documentation sequence, topic coverage manifest, tool-call transcript, output bytes, and final fixture state. For approved agent evaluations, record input/output/image tokens, call count, task completion, and cost using the same model and configuration on both sides.

Acceptance requires complete topic coverage, preserved failure behavior, lower initial documentation volume, and no loss of task completion. Catalog reduction alone does not establish task-level savings.

## First deliverable and rollback

Deliver the topic registry, bootstrap, help API, and lifecycle E2Es while preserving existing profiles. Reverting to full-guide emission should be a small local change because the full guide is still composed from the same registry. Avoid a permanent proliferation of documentation modes.
