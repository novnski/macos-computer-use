# Architecture decisions

## 1. Separate production ownership from independent verification

**Accepted.** Use Cargo manifests for dependencies, the shipping implementation for behavior, and independent client/fixture contracts for verification. Never eliminate an oracle solely because its expected values match the product. Examples include the pinned public-tool baseline and native fixture state after an action.

**Alternatives considered.** Generating both sides of a contract test from the implementation would hide drift. Keeping separate production lists forces feature additions to update unrelated files. Prefer one production owner and a deliberately separate oracle.

## 2. Preserve proven process and runtime boundaries

**Accepted.** A child process that must restore state after its parent dies needs a separate lifetime. Sharing its data contract does not require a dependency on the entire parent. Conversely, a new crate for every source fragment would distribute implicit state and duplicate admission rules.

The previous engine-envelope extraction was reverted after a measured regression (`05fd314b`, `9ef0818c`). A peer-identity check also broke proxied engines (`8158f5f5`). Future changes to those boundaries require the mixed-owner, proxy and performance evidence applicable to the change.

## 3. Put restoration below engine admission

**Accepted.** The existing guard package owns the preference keys, domain validation, request/events, journal and restoration. The engine owns the permission checks, sandboxed-app decision, child supervision and action result. Both the sibling executable and the server fallback use the same guard implementation. Keeping recovery in both existing startup entry points preserves independently started owners.

Moving the complete engine into the child made engine changes invalidate an independent helper. Moving target authorization into the helper would pass engine policy across a durable preference boundary. Using a library target in the existing helper package avoids both dependencies and retains the binary name, serialized journal, and external process contract.

## 4. Declare core tools with their published definitions

**Accepted.** Keep one core definition per name in the tool-schema crate. The server projects the full catalog in its existing order and validates calls using the complete schemas. Unknown names in the core definitions or duplicate core names are errors. The full profile and the existing Rust membership API remain available.

Generating all schemas from the historical oracle would couple the test to the implementation. Keeping parallel name lists requires synchronized edits and allows orphaned rows. The immutable external contract remains the independent release check.

## 5. Keep one production inventory of native executables

**Accepted.** One typed product table supplies Cargo package and binary names, bundle paths and receipt roles. Both staging and the packaging inventory consume it. The workspace-membership precheck also uses the table, including builds that stage existing binaries.

The installer and guest distribution verifier check the result from the perspective of independently built clients. Sharing the producer table with those consumers would allow a missing executable to disappear from both the build and its acceptance criteria. Their lists remain independent.

## 6. Validate the suite registry before selecting guest work

**Accepted.** The registry owns command names, explicit aliases, prerequisite groups and crate coverage. Rust validates references and expands the selection. Mutual prerequisites are deliberate for paired performance suites. The final expanded selection is subject to the existing approval/cost policy.

Legacy VM entry points still select ordinary suites and preserve standalone alias receipt names. Deleting those active callers or moving compilation into the guest would break supported workflows. The uncalled second implementation of dependency expansion and its unused exports have been removed.

## 7. Check dependency direction against Cargo's graph

**Accepted.** The native architecture command reads Cargo metadata through the project build guard. It resolves local dependency paths to workspace members, includes build dependencies and follows transitive workspace edges. Standalone clients and leaf capabilities must continue to compile without the engine. Shipping code must not take a dependency on the developer tool. Crate coverage mappings must name real workspace members.

A checked-in copy of every edge would need to be edited in tandem with each manifest. Cargo already owns those edges. The checker stores only directional restrictions. The source gate calls it on the host, where the pinned toolchain is available. Guest workload selection continues to use the runner's embedded registry.

## 8. Share the check while preserving where it runs

**Accepted.** For a target read, check the request control, the target's operator policy, and then the intervention state. Menus, waits, workflows and input preparation previously repeated this exact sequence. Each caller still owns the point at which it is invoked and any additional foreground, lease or target-specific checks.

After a key or pointer event is delivered, the same interruption has a different meaning. Native keyboard and pointer paths use one post-dispatch mapping that also checks whether the target has terminated. Retaining separate pre-dispatch and post-dispatch operations preserves no-replay behavior. Combining them under a Boolean mode would make the action boundary harder to inspect.

## 9. Dispatch each public tool name in one adapter

**Accepted.** Route non-input methods directly and delegate the remainder to the input adapter. The adapter selects its concrete operation and rejects an unknown name. Schema validation, action authority, cancellation, error shaping and publication remain on their existing boundaries. Both MCP and the worker compatibility route enter the same dispatcher.

A separate list of input names in front of a second match forced each new action to change two files. Generating another routing table would move that coordination into the generator.

## 10. Keep geometric predicates on their coordinate type

**Accepted.** ElementFrame owns screen-space center, inclusive point membership and strict rectangle overlap. They are distinct operations. Display selection additionally rejects invalid candidate extents. Preserve the existing half-open pixel-buffer bounds, frame clipping, segment intersection and tolerance-based matching in their respective APIs. No new geometry crate is needed for one existing shared type.

## 11. Keep defaults with the store that owns the setting

**Accepted.** CFPreferences owns interface keys. The activity JSON store owns its own defaults, including notice position and retention. Settings read and reset consume those ordered entries. Legacy history keys in the public snapshot and updates remain aliases over activity retention and recording.

An operation spanning both stores is not atomic today. Preserve reset's existing order and per-key readback, so a failed write has the same observable boundary. Rewriting a preferences dictionary or JSON file entirely from defaults would erase opaque keys from older and newer clients.

## 12. Keep pre-build suite discovery available

**Accepted.** Both the pre-build VM scripts and the compiled Rust planner project the same registry into an ordinary suite list. Direct VM and guest commands need the list before a host tool may be built. Requiring another compiler or subprocess at module load would change their startup requirements. Keep the short bootstrap projection and compare its ordered output against the real Rust planner in the maintenance gate. A standalone compatibility alias retains its name, and the canonical name takes precedence when both are selected.

## 13. Let the activity store own its directory and file primitives

**Accepted.** The journal writer previously obtained its directory from activity settings, while activity settings depended on a nested journal module to read, lock and replace files. Both now call the same activity store. It owns directory selection, private file preparation, lock lifetime and durable file I/O. Journal scheduling and settings validation remain in their respective modules. First read uses the non-creating path, and lock acquisition still checks thumbnail and lock-file safety.

## 14. Keep gateway runtime selection within gateway configuration

**Accepted.** The former runtime module held only the selected server/socket, their identity and child command configuration. It returned configuration errors while configuration depended on its type and loader. Keep the type and its implementation together in the existing configuration module. The daemon and IPC layer still use its methods and runtime label. This removes a module and the reverse dependency without a new error adapter or trait.

## 15. Limit foreign-window text to classified warning evidence

**Accepted by delegated product decision.** A newly appeared foreign window is useful context even without its contents. Ordinary notices carry owner/window metadata, timing, bounds and overlap. Only a validated non-Apple window classified as a system lookalike may publish the existing bounded static text and button labels. Text fields, secure values and foreign action handles remain excluded. If classification cannot finish, emit only metadata. Existing owner/policy exclusions remain in force.

Publishing all successfully read foreign labels conflicted with the ordinary Rust fixture. Removing warning evidence entirely would discard a tested capability. Keep classification and evidence selection together in the foreign-window producer so every public adapter sees the same visibility policy.

## 16. Make transport and diagnostic dependencies directional

**Accepted.** Public errors belong to the error-mapping module; descriptor provenance and native image resolution belong to image output. The server transport owns both connection phases and uses the control protocol's existing framing and health rules. The fenced engine caller privately owns its raw dispatch. The CLI doctor and diagnostics consume a worker's read-only readiness receipt. Direct commands and waits consume selectors. These moves leave serialization, cancellation, public error messages and receipt contents at their existing boundaries.

**Pending larger designs.** The GPUI coordinator, native engine and teaching workflow have remaining mutual dependencies. Extracting a global event enum or introducing a trait solely to remove a graph edge would leave lifecycle and state ownership unresolved. The next design must assign the actual lifetimes as well as their types.

## Teaching and demonstration panel lifetime

The panel registry owns presentation acknowledgement, session matching, answer consumption, timeout, abandonment and the native close acknowledgement. Both teaching and demonstration use the same drop guard. Clients that poll across requests keep the explicit close operation. The workflow selector continues to own the target matching shared by teaching. Only moving the guard would leave the registry split between the two clients. The public request types and serialized fields remain stable.

## Operator commands and presentation

AppKit controls, menus, teach panels and sheets send the same typed commands to the GPUI event loop. Their payloads own the dialog permit through asynchronous delivery. App startup shares one journal with the controller, presentation and bounded quit flush. The controller publishes its last accepted settings snapshot separately from the editable window state. The presentation loop reads that snapshot. The previous global also held an unread revision and required asynchronous discovery of the sender. Both are removed. Existing native control identifiers, selectors, modal responses and revision checks stay at their original boundaries.

## Native identity, activation and desktop ownership

Process birth and UID reads share the exact-size kernel query. Session enrollment still rejects a mismatched PID and settled zombies. Existing lock and health receipts keep their saturating microsecond encoding. Installed-bundle discovery owns its ordered directory list, cap, sorting and deduplication. Capture capability advertisement and operation both read the production flag on the capture artifact contract.

Native frontmost-process readback and activation now have a single platform owner. The focus guard and foreground lease decide when restoration is allowed. The engine starts the serial desktop owner with its real operator, intervention, focus and background policies. Its registry retains the sender, activity flag and shutdown behavior. This removes the registry’s construction dependency on four unrelated state owners.

## Foreground policy is independent of a foreground lease

The operator’s persisted mode, idle threshold, permission to use the foreground and current idle readback belong to one owner. Desktop menu dispatch and foreground leases both consult it. A lease continues to own temporary focus, action delivery and restoration. The private-VM diagnostic predicate belongs to the existing private-engine configuration owner. The same verified predicate is used at every diagnostic caller.

## Product and E2E fixtures share Cargo dependency features

The Rust developer driver owns the shipping package list and the three development example targets. Both builds select the same product packages so Cargo can reuse the engine library. The app build requests the shipping binaries. The fixture build links the explicitly named examples and returns their staging paths to the support packager. Keep product signing and the support manifest as independent phases so app-only builds stay focused and the measured product phase remains comparable. The support script still verifies signed aliases against the candidate, uses its native slice for a universal package and propagates the build guard’s failure status.

## Guest fixture symbols stay with their Cargo originals

The support build explicitly stages the three Rust examples through the native developer driver. It validates the requested architecture, strips local symbols on private temporary copies and records the hashes of the staged files. All three copies must prepare successfully before a prior destination is replaced. Publication is atomic per file. If a final rename fails, rerun preparation before using those aliases. The VM gate verifies the staged files against the support manifest. The original binaries under the Cargo release examples directory retain their symbols and matching Mach-O UUIDs for debugging. Signed product aliases remain byte-for-byte copies. Compile-only callers may request a different target without replacing their current guest aliases.

## The native developer tool builds the independent pasteboard fixture

The two Swift files remain the independent test oracle. The Rust driver owns compilation, cache validation and staging. It compiles an immutable snapshot of the exact sources recorded in the cache key and signs a private copy with the established fixture identifier and timestamp policy. Cache hits use bytes verified in memory. Compilation, signing and public output updates use one writer per checkout. The support packager receives the same manifest entry and the historical baseline still reads its own pinned sources.

## Verification can follow a committed agent change

The native planner compares the checkout to HEAD by default. Agents that commit before testing can specify `--base COMMIT` on the existing plan or VM verification entry point. Resolve the reference to a commit once, record its object ID, and compare with the working tree so staged, unstaged and untracked edits are also covered. Use the same suite selection, dependencies, release matrix and cost rules for both comparisons. Explicit suite or crate selection keeps its existing precedence.

## Focus policy retains a captured Space through a narrow interface

The engine supplies the native capture function when it creates the focus guard. The guard owns session admission, causal windows, polling, and cleanup. A captured Space supplies its recorded PID, a live change check, and exact restoration. Native code owns the immutable window and Space data and the mutex protecting its AX proxy. Target enrollment and polling share one reference-counted snapshot. A foreground lease borrows its own snapshot and validates the hardware generation before preparing a restore. The original input, process, window and Space checks still run inside the native implementation.

Moving desktop ownership would also move lifetime responsibilities for the excluded Agent Desk. Moving the low-level Space reader would expose AX budgets, topology and process identity across several modules. Binding capture at construction leaves each existing launch path in control of when it reads the desktop, and leaves the concrete action guard with its existing owner.
