# Proposal 4 Derive interfaces from one operation contract

Prepared 1 November 2026 against `main` at `c7bb87d2`. This is a proposed implementation plan. Verify the current production runtime and file ownership before starting.

Read the [overview and shared verification workflow](../COMPLEXITY-REDUCTION-IMPLEMENTATION-BRIEF.md) alongside this proposal. Preserve all capabilities and unrelated work; write failure cases and native-fixture E2E scenarios before implementation. Run E2Es only in the existing VM workflow, add no unit tests, and do not replay uncertain actions. Benchmarks require the authorization and cost cap described in the overview.


## Existing behavior and opportunity

Public validation lives in TypeScript/Zod modules such as [src/native-actions.ts](../../src/native-actions.ts) and [src/ax-actions.ts](../../src/ax-actions.ts). Swift dispatch and parsing live in [native/Worker.swift](../../native/Worker.swift) and its operation helpers. Rust has typed requests in [crates/mcu-engine/src/service_protocol.inc.rs](../../crates/mcu-engine/src/service_protocol.inc.rs). CLI, JavaScript, batch, and workflow adapters add other representations.

These interfaces overlap without being identical. Generating every interface directly from one internal enum would lose public aliases, defaults, and differences in authority. The useful simplification is one versioned wire contract plus small explicit adapters for intentional differences.

## Proposed design

Start from the supported public schema for one operation, rather than inventing a new schema language. Define a narrow contract record that identifies the operation, input/output schema, public names, defaults, and named semantic checks.

Generate mechanical material: field types, serialization names, required/optional handling, documentation tables, and dispatch registration where appropriate. Retain handwritten behavior for target resolution, permission checks, foreground policy, action execution, cancellation, and uncertain outcomes.

Keep these responsibilities distinct:

| Responsibility | Owner |
| --- | --- |
| Fields, types, defaults, wire names, structural limits | Canonical contract and generated bindings |
| Public aliases and interface-specific adaptation | Small explicit adapters |
| Cross-field and state-dependent rules | Named handwritten validators |
| Native behavior and action authority | Existing engine implementation |
| Expected behavior | Independently authored E2E scenarios |

Zod refinements and transforms do not all translate into JSON Schema. Represent them as named checks or leave that part of the adapter handwritten. Generate only the common supported subset; unsupported constructs should fail generation rather than silently weaken validation.

A proposed pilot layout is `contracts/operations/set-value.ts` for the canonical schema and operation metadata, `scripts/generate-contracts.ts` for the generator, and clearly marked generated modules beside each consumer. Reuse the existing public schema instead of copying it into the new file and retaining the old definition. An operation record can reference its public names, wire method, input/output schema, and semantic validator names. It must not embed executable native behavior. Proposed `generate:contracts` and `check:contracts` commands would respectively write deterministic output and generate into a temporary directory for comparison; these commands do not exist yet. Sort output consistently and omit timestamps from generated code.

## Implementation sequence

1. Inventory one operation across MCP, JavaScript, CLI, Swift, and the Rust candidate. Record intentional differences, public defaults, unknown-field handling, error behavior, and result shape.
2. Choose a small typed operation such as setting a value for the pilot. Begin with wire request/response fields; do not migrate the whole action family at once.
3. Establish one contract source and deterministic generation. Generated files identify their source and generator version. A check command reports drift without rewriting files during CI.
4. Generate the TypeScript wire type and one native decoder/encoder. Keep semantic validation and dispatch behavior unchanged. Add Rust bindings only if that runtime currently implements the same contract; otherwise retain an explicit adapter or unsupported status.
5. Replace repeated conversion code in the pilot with typed values and thin boundary adapters. Serialize at real process boundaries rather than using JSON round trips as an internal object-conversion mechanism.
6. Run the same public E2Es against the old and new implementations. Keep independent expected outputs and native fixture effects.
7. Evaluate whether handwritten code, duplicated decisions, and change effort actually decreased before extending to waits, selectors, batches, or workflows.

Likely owners: operation schema modules, CLI and `cua` adapters for the selected operation, native operation parsers, the relevant Rust request types, a small generator under `scripts/`, and the existing check/build entrypoints. Keep generated output scoped; this should not become a general framework.

## Failure cases to capture before coding

- Optional, missing, and null inputs become interchangeable when they were distinct.
- Default values, unknown-field handling, aliases, or numeric bounds change.
- A generated schema omits a Zod refinement and accepts a previously invalid request.
- A structural validator is mistaken for fresh target, permission, or policy validation.
- Rust and Swift represent integer ranges or enum variants differently.
- Generation is nondeterministic or leaves stale generated files after renaming an operation.
- Tests derive expected results from the same generated code and miss a shared bug.
- A broad conversion loses the distinction between refused, dispatched, verified, and unknown outcomes.
- The generator costs more to maintain than the duplicate adapters it replaces.

## E2E acceptance and evidence

For the pilot, use `protocol`, `native`, `native-actions`, `runtime`, and `cli` as relevant; add the matching Rust suites if those bindings change. Exercise valid calls through each public interface, missing/null/extra fields, invalid bounds, stale IDs, secure fields, Stop, cancellation, and native readback.

Retain an interface compatibility table, before/after schemas, independent fixture transcripts, native readback, generated-source hashes, and the source-drift check result. Track handwritten adapter lines separately from generated lines, plus the number of independently maintained definitions per field or default. Smaller line counts alone do not establish simpler behavior.

## First deliverable and rollback

Deliver one generated contract end to end. Keep the previous wire format and native behavior so the pilot can be reverted independently. Expansion requires evidence that the pilot removes duplication without adding another competing definition of the same operation.
