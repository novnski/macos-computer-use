# Internal Rust module dependencies

Run `./scripts/mcu-dev architecture --modules` from a checkout. The JSON report includes file ownership by Cargo package, target kind and target name, top-level named-module dependencies, one source witness for each edge, and mutually reachable groups. `--source-checkout PATH` can inspect an earlier revision. `architecture --check` is part of the normal source gate.

The scanner follows literal Rust source includes in item or expression position, inline and external modules, direct literal path overrides and literal path alternatives in cfg_attr. It keeps the physical source directory separate from the logical module name. It scans the union of target configurations. It distinguishes module containment from explicit `crate`, `self` and `super` references. It also collects qualified paths in handwritten macro token trees, including `json!` and `tokio::select!`. Literal strings and comments do not create edges. Macro tokens are conservative evidence of written references; the scanner does not execute macros or infer receiver types. A nonliteral generated include produces a diagnostic. Stringification, comments and literals are excluded as data. Unmapped tracked/working Rust files and missing conditional path alternatives are reported separately. Cargo checks the active target configuration. The installed program does not contain this developer-only parser.

At `1441c4bd` the census assigned 497 Rust files and found eleven cyclic groups. At `77ef82a7` it assigns all 503 Rust files, with 235 written edges. Five modules remain in two cyclic groups. The [open inventory](../../contracts/architecture/open-module-cycles.json) contains their exact names and is checked by the source gate. The earlier independent rust-analyzer comparison and compiler-accepted syntax fixtures are recorded in the [verification scorecard](verification.md).

## Completed ownership changes

Teaching and demonstration share one panel registry and drop guard. The registry alone matches sessions, consumes answers, limits retained panels, handles abandonment and observes the native close acknowledgement. Teaching still reuses the saved-workflow target selector. Operator views share typed AppKit controls, commands and modal permits. The controller owns the published settings snapshot and its revision. Startup shares the journal, including its bounded quit flush. Native process identity, frontmost-process readback and installed-bundle discovery have separate owners. Stored foreground policy and the private-VM diagnostic predicate are independent of temporary foreground leases. The desktop registry owns the command channel and its shutdown. The engine supplies its serial worker.

## Remaining engineering work

| Modules | Coupling and next acceptance |
| --- | --- |
| `focus`, `native` | The guard reads and restores an exact native window and Space. Supported desktop topology reads its session’s guarded target PIDs when the serial owner handles the request. Release-excluded Agent Desk retains a concrete focus guard for each moved target until cleanup. Foreground lease and companion Space/pixel restoration passed on control and candidate. Before relocating the retained guard, obtain a passing moved-target lifecycle control for the excluded feature. Preserve the session snapshot timing and shutdown ordering. |
| `action_lock`, `action_lock_health`, `health` | Health reports the actual holder and runs a private main-queue diagnostic under the real input permit. Lock acquisition publishes the active request before the holder record. A split must preserve that ordering, drop on every failure and distinguish an unresponsive owner from a responsive one. Use the worker-health holder, recovery and main-queue fixtures on a passing control before moving that lifecycle. |

The [paired fixture index](ownership-verification.json) records the actual outcomes. Compilation and a source graph do not exercise the lifetime contracts in this table.
