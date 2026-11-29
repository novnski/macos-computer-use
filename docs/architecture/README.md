# Architecture and ownership

An agent connects over MCP stdio, optionally through a reconnecting gateway. The signed menu-bar app owns macOS permissions and starts the engine. An observation identifies a particular app and grants single-use input authority. The server publishes that authority to a session. The engine validates it immediately before native delivery and reads back the result. An uncertain effect must never be replayed. The system is useful even when another application is frontmost.

## Workspace graph

Run `./scripts/mcu-dev architecture` to emit the complete current workspace dependency graph as JSON. Cargo manifests own the edges, including renamed local packages and target-conditional build dependencies. The graph excludes test-only dependencies. The standard source gate rejects cycles, product dependencies on the developer tool, an engine link from an independent component, and verification mappings for unknown Cargo packages. Each failure reports the dependency path or the missing member.

| Package | Public boundary |
| --- | --- |
| mcu-app | App lifecycle, menu, preferences UI, operator Stop/Pause, engine host |
| mcu-cli | Commands, doctor, installation/rollback, MCP launch |
| mcu-server | MCP catalog, argument adaptation, dispatch, result shaping and publication |
| mcu-gateway | Reconnecting client sessions and child routing |
| mcu-engine | Engine service requests, authority, native observation, input and recovery |
| mcu-image | Validate and decode bounded image input |
| mcu-protocol | Framing, deadlines, trace context and result/error envelopes |
| mcu-telemetry | Event emission, quotas, buffering and bounded trace storage |
| mcu-tool-schema | Tool profiles and native argument normalization |
| mcu-scripts | AppleScript helper process and Apple events |
| mcu-substitution-guard | Independent child that temporarily changes app-domain text preferences and restores them |
| mcu-e2e | Native guest conformance suites and independent stdio MCP client, used only by the developer driver |
| mcu-cargo | Shared build admission, worktree disk accounting, compiler supervision and cache policy; callable directly on the host and through the guest developer driver |
| mcu-dev | Source identity, contract generation, coverage selection, packaging and artifact verification |

## Data and state

| State or decision | Authority and lifetime | Consumer boundary |
| --- | --- | --- |
| Running processes, AX trees, windows, focus, Spaces, TCC | macOS. Native reads in `mcu-engine` create bounded snapshots. | UI and MCP clients see projected results. Freshness and permission checks stay on the operation path. |
| Observation IDs, element IDs, TTLs, effects | The app-owned `LocalEngine` and its observation store. The publishing server associates usable results with one session. | CLI, MCP, workflows and batches must use the same engine admission. See `rust-publication-authority.md` under features. |
| Cross-process input ownership | Per-UID flock and validated owner record. Request control owns the deadline and cancellation. | Claiming an observation and sending the effect are separate steps. Socket loss after dispatch has an uncertain outcome. |
| Operator consent, per-app policy, intervention, foreground leases | App preferences persist operator choices. Engine operator, intervention and foreground state enforce them through request checkpoints. | Settings, menu and hotkey request changes. Native dispatch revalidates them. |
| Sessions and children | Gateway retains its client sessions. The engine owns per-session observations, resources and lifecycle admission. Server peers own wire connections. | Owner identity and publication acknowledgements cross the socket. A proxy is a supported caller. |
| Capture bytes, recording and perception | Engine capture artifact runtime, recording registry, perception and admission state. | The server delivers bounded images or leased artifacts. `mcu-image` owns image admission at its own boundary. |
| Saved workflows, teaching and launch placement | Engine workflow registry and persistence format, teach state and launch placement registry. | MCP or UI submits a command. The engine owns replay constraints and native readback. |
| Target app substitution preferences | Target-owned CFPreferences values. The helper temporarily owns a domain under flock and persists a versioned journal of exact priors. | Parent checks cancellation and identity, child restores on EOF/timeout, next worker recovers abandoned journals. |
| Activity, display and diagnostic output | Engine presentation metadata, app journal and preferences, telemetry writer with its own lifetime. | UI renders snapshots. Diagnostic output must not transfer app contents outside the allowed contract. |
| Catalog, build, test and evaluation state | Shipping tool contracts and core presentation, Cargo manifests/lockfile, package receipts, suite registry, VM lease, content-addressed artifacts. | Test oracles have independent expectations. Performance suites need their explicit approval and cost policy. |

Start at `crates/mcu-engine/src/service_state.inc.rs` for every field owned by `LocalEngine`. For persistent formats, search from their readers and writers before moving a type. The fixture and the system storing the original data are independent readback authorities.

## Repository surfaces

| Tracked surface | Role and historical decisions |
| --- | --- |
| `crates/`, root Cargo manifests | Shipping Rust and native development tooling. `include!` fragments inside the engine share lexical scope and are not independent crates. Most capability code belongs below the CLI/MCP/UI layer. |
| `assets/`, `skills/`, `packaging/` | Signed resources, distributed agent instructions and external installation formats. Installation is a consumer of the packaged contract. |
| `contracts/` | Generator inputs for operations with a migrated contract, currently set-value. Check generated output with `./scripts/mcu-dev contract --check`. |
| `src/`, `native/` | Historical TypeScript and Swift implementations plus retained tool/fixture inputs. Verify imports, compiler inputs, legacy-baseline launchers and explicit suites before deletion. The native delivery decision is recorded at `4dede4a5`. |
| `design/` | SwiftUI prototypes, design kit, rendering and gallery. The shipping app's operator surfaces live in `mcu-app`. |
| `e2e/`, `eval/` | Real fixtures, independent contract oracles, VM tests and evaluation adapters. A parked suite can still be explicitly invoked. |
| `scripts/`, root Bun/Python/tool configs, `.githooks/` | Existing VM orchestration, Cargo guard, packaging support and precommit checks. The Rust developer executable owns the operations exposed by `scripts/mcu-dev`. |
| `docs/` | Feature contracts, migration history, release/benchmark evidence and frozen research ledgers. The research map describes its own pinned revision. |

The baseline contained 1,845 tracked paths, including 841 TypeScript, 497 Rust and 209 Swift files. A file count does not establish product reachability. The compile graph, packaged inventory, guest support manifest and fixture imports answer different questions. See [decisions](decisions.md) and the [progress and task pool](progress.md).

## Reproducing the wider source inventory

Use `git ls-files -z` for the tracked-file census. `./scripts/mcu-dev snapshot` records the path, mode and SHA-256 of every tracked or relevant untracked source. Use `bun x tsc --noEmit --traceResolution` to inspect TypeScript resolution, including fixture imports. The compiled suite commands, aliases, prerequisites and support classes are in `scripts/vm-suites.json`; `./scripts/mcu-dev plan --all` reports the ordinary matrix. Independent guest package inventory verifies what actually ships. Historical feature coverage is indexed under `docs/research-map`, at the explicitly recorded historical revision.

[Public capabilities, alternate implementations and retained source callers](capabilities.md)

For within-crate ownership use `./scripts/mcu-dev architecture --modules`. The [module-cycle map](module-cycles.md) explains what the scanner measures and the two remaining lifecycle groups and their verification requirements.
