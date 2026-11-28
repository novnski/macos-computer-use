# Architecture governance progress and task pool

Baseline `1441c4bd`. Work on an isolated branch. Each implementation entry needs a real caller, a behavior or build baseline, migrated callers, independent review and verification.

| Area | Finding | Disposition or next evidence |
| --- | --- | --- |
| UI, design system | Shipping native menu/settings coexist with design prototypes and historical UI. | Keep product policy in the engine. Audit build/fixture inputs before retiring any design or Swift source. |
| Business logic, permissions, persistence | Substitution helper imports the whole engine for a single stdio operation. | Invert dependency. Preserve journal version, exact preference types, refusal/cancellation, child lifetime, server fallback and non-macOS behavior. |
| Public contracts and configuration | Core membership is listed in Rust and in the slim presentation catalog. | Canonicalize membership, preserve published order and byte-level output, keep the test oracle independent. |
| Data access and caching | Observation TTL/cache, private artifact store and immutable source objects have distinct lifetime and owner checks. | Keep independent readback; use existing capture evidence before sharing persistence. |
| Configuration and environment | Package identity, preferences domains, transport settings and fixture overrides can use similar identifiers for different purposes. | Trace definitions and readers, preserve environment and on-disk compatibility. |
| Permissions and authentication | OS permission checks, operator policy and session/element authority guard different boundaries. | Keep the live checks and trace the exact authority before migrating them. |
| State and data flow | Engine stores and OS authority have intentionally different ownership. Several same-shaped helpers manipulate observations and frames. | Inspect callers and coordinate conventions before merging. |
| Error handling and retry | Process transport and domain action refusal use different outcomes. | Keep uncertain delivery and no-replay paths. Do not reopen the reverted envelope extraction from source resemblance alone. |
| Logging and observability | Separate wire, engine and independent fixture timestamps measure different work. | Preserve the linked interaction receipt and redaction contracts. |
| Directories, names and shared utilities | `include!` leaves many names in a shared engine namespace. Geometry/window helpers have repeated bodies. | Check complete signatures, boundary behavior and consumers. Prefer existing types when semantics match. |
| Build and packaging | Native packaging enumerates executables in the stage and inventory paths. Installer and independent release verifiers also have lists. | Unify the producer's layout. Preserve the independently pinned verifier contract. |
| Test selection | An uncalled TypeScript dependency expander duplicates Rust, and misspelled registry targets can escape detection. | Remove unused paths; validate the suite graph and keep supported explicit aliases. |
| Legacy implementations | Development suites still select retained and baseline implementations; native-only distribution is an explicit contract. | Establish transitive entrypoint/asset reachability before deletions. Broad retirements or public changes need an explicit product decision. |

## Rounds

- Inventory. Located all 12 workspace packages, their direct dependencies, the signed product/support split and the main state owners. Recorded previous rejected designs and the existing verification paths. The machine census records tracked paths, static references and duplicate candidates; static matches require caller review.

- Guard dependency. Moved the existing preference journal, recovery and executable pipe protocol into the helper package. The engine retains target/cancellation policy and its public facade. The normal dependency closure on arm64 macOS dropped from 121 to 24 package IDs. Source compiles for both owners. The unchanged D3 VM fixture and reviewer verdict are tracked separately from the compile check.
- Core catalog. Moved the slim definitions to the schema owner and removed the parallel 16-name Rust list. Captured baseline catalog bytes for default, core and full with the same client arguments. Compare all three after rebuilding.
- Native packaging. Replaced parallel producer lists used by the Cargo build, staging, membership precheck, permission normalization and signed inventory with one table. Preserve the staging order and six role names, compare package output and run the independent distribution verifier.
- Verification routing. Added source-gate validation for duplicate suite names, unknown references, alias loops and inconsistent alias commands. Deleted the unused TypeScript dependency expander. The Rust planner now checks the cost policy after expansion. Added guest CLI scenarios for bad registries and for selecting the isolated substitution guard.
- Observed window identity. Moved the two byte-identical matching bodies from blockers and distractions onto `Observation`. Both callers retain their own eligibility, parent-window and freshness rules. Continue to ignore origin, accept either empty title, require strictly less than two points of size difference, and select the first matching window.
- Architecture enforcement. `./scripts/mcu-dev architecture` builds the graph from guarded Cargo metadata, validates transitive boundaries and checks suite-to-crate references. `check:source` runs the same checks. Agent consumers can request JSON from Cargo metadata without wrapper banners in stdout.
- Input interruption and refusal. Consolidated the repeated request/operator/intervention sequence and the identical keyboard/pointer post-dispatch error mapping. Original call sites, target identity, lease checks, error variants and ordering stay at their existing boundaries. Native key, pointer, menu and workflow fixtures exercise the affected paths.
- MCP dispatch. Removed the parallel eleven-name input list; the input adapter is the sole dispatch owner for those names. Core publication metadata and routing are separate responsibilities. Both public MCP and worker callers still use the same native dispatcher.
