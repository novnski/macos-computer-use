# Proposal 3 Execute search projection inside the native worker

Prepared 1 November 2026 against `main` at `c7bb87d2`. This is a proposed implementation plan. Verify the current production runtime and file ownership before starting.

Read the [overview and shared verification workflow](../COMPLEXITY-REDUCTION-IMPLEMENTATION-BRIEF.md) alongside this proposal. Preserve all capabilities and unrelated work; write failure cases and native-fixture E2E scenarios before implementation. Run E2Es only in the existing VM workflow, add no unit tests, and do not replay uncertain actions. Benchmarks require the authorization and cost cap described in the overview.


## Existing behavior and opportunity

In [src/perception.ts](../../src/perception.ts), `macos_find` invokes `observe` with `limit: 2000` and `depth: 30`, receives the tree, applies `matchesQuery`, and slices the matching rows. [native/Worker.swift](../../native/Worker.swift) owns observation traversal, budgets, target retention, and observation identity.

Filtering late means the process boundary carries elements the caller will discard. The safest first improvement moves result projection across that boundary without changing traversal or target authority.

## Proposed design

Add an internal search request to the worker. Keep the public `macos_find` interface and its result semantics. The first version performs the same bounded traversal, retains the same authoritative targets, and returns only matching rows plus the existing metadata.

Illustrative request shape:

```json
{
  "method": "find",
  "app": "Exact app name",
  "query": { "role": "button", "title": "Save" },
  "resultLimit": 20,
  "traversal": { "limit": 2000, "depth": 30 }
}
```

Separate the number of returned matches from traversal limits. Returning 20 matches does not justify stopping traversal when the response promises a total count. Preserve the meaning of `searched`, `total`, truncation, ordering, and case-insensitive substring matching.

The second phase can specialize attribute reads: read fields needed for matching first, then complete required result and action-validation metadata for matches. Count visited nodes independently of emitted rows. Otherwise a sparse match set could accidentally disable the 2,000-node budget.

Incremental caches are a separate later phase. Accessibility events can help invalidate cached data, but absent notifications do not prove unchanged state. The first delivery should not rely on a persistent cache.

## Implementation sequence

1. Freeze the current query semantics using fixture scenarios: roles, text/value/title matching, normalization, ordering, duplicates, empty results, limits, and truncated trees. Include Unicode cases because JavaScript and Swift string operations may differ.
2. Extract a reusable native traversal result/projection boundary. Keep observation registration and target retention shared with ordinary observe.
3. Add native search dispatch and capability negotiation. Compute matches before JSON serialization while preserving the existing traversal and metadata.
4. Route `macos_find` through native search when supported. Keep the current TypeScript filter as a mixed-version fallback. Validate that the new response includes the expected observation authority and counts.
5. Prove result and action equivalence through the public MCP endpoint, then remove redundant copying in the new path.
6. Only after that, evaluate reduced attribute reads. Preserve deadline, node/depth budgets, blocker handling, stable IDs, redaction, and fresh action validation. Do not claim AX traversal savings from projection alone.

Likely owners: `src/perception.ts`, `src/native.ts`, `native/Worker.swift`, the current AX traversal helpers, `e2e/perception.ts`, and native fixture sources. Browser query pushdown should be a separate extension using the browser's own selectors and identity rules.

## Failure cases to capture before coding

- A result cap changes total counts or hides a second ambiguous target.
- Nonmatching rows no longer count against the traversal budget.
- Matching differs across languages for role prefixes, Unicode, whitespace, or case conversion.
- A secure field leaks through matching or a projected value.
- Filtering changes element IDs, traversal order, parent relationships, or target ownership.
- A returned match cannot be used for the same action that worked before.
- Partial or timed-out traversal is labeled complete.
- A cached or projected result bypasses the explicit observation required after user intervention.
- An old worker silently ignores the new request and returns a misleading result.

## E2E acceptance and evidence

Use `native`, `perception`, `blockers`, and `intervention`, adding other touched suites where needed. Include dense controls, multiple matching labels, multiple windows, secure fields, truncation, slow AX nodes, and an action on the returned control followed by fixture readback.

Compare normalized results from independently established fixture states. IDs and timestamps may legitimately vary between separate observations; compare semantic target identity, ordering, counts, fields, and refusal behavior. Exercise the actual returned IDs for action validity.

Retain baseline/candidate result JSON, normalized comparisons, serialized IPC byte counts, traversal counters, truncation causes, final fixture state, and the selected-suite report. Performance comparisons require an explicit plan and approval under the repository's benchmark rules.

## First deliverable and rollback

Deliver native filtering with unchanged traversal. Accept it when result semantics and authority match while large-tree IPC payloads shrink. Roll back the routing to TypeScript filtering without changing the public API. Attribute-read optimization can follow as its own measured change.
