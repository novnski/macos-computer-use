# RM-044 integrated menu/lifecycle subset

Status: integrated and native-VM gated. RM-044 remains open for the production-schema and broader
system-operation scope listed below.

Final implementation and E2E commits run from `61f0215` through `313e87d`. The exact built code/test
tree passes the combined domain gate on `mcu-macos-27b` at
`2026-10-21T16-38-38-485Z`: `rust-menus` in 33 seconds and `rust-system-lifecycle` 24/24 in
34 seconds. Two lifecycle passes at `16-15-47-895Z` and `16-18-20-669Z` establish exact-process
cleanup and repeatability; the latter has an empty pre-fresh candidate set. The focused menu run
`15-19-54-919Z` retains lock, cancellation, flushed-trace and embedded-Unknown evidence.

The current prep branch starts at pushed main `232a91e` and replays the earlier preparation,
which combined these reviewed chains on `e3de385`:

- App menus: `0273665` → `a362064` → `4fe870e` from `codex/rm044-ax-system`.
- Lifecycle/windows: `1a6512f` → `bb8f3a5e` from
  `codex/rm044b-system-lifecycle-reviewfix-61`.

The earlier menu merge `469ac23` maps to `72769a4`; lifecycle merge `96e38a5` maps to `fe65ad1`;
the combined authority E2E commit `7d9a5d5` maps to `f4137f4`. Merge deltas were replayed against
their first parents, so the original source heads are references rather than ancestors of this
candidate. Their reviews and follow-up fixes remain auditable through those mappings.

## Ownership and conflict resolution

Menu-specific engine fragments, the migration `mcu_rust_menu` router, menu fixture probes and
`rust-menus` remain the menu domain. Typed `system_read`/`system_action`, process/launch/window
identity, focus enrollment, the lifecycle fixture and `rust-system-lifecycle` remain the lifecycle
domain. The shared request/response enums, dispatch, error outcomes, metadata and suite registry
contain both domains.

Main had already extracted error implementations and service entrypoints after the source branches
split. The integration keeps `engine_error_impl.inc.rs` and `service_entrypoints.inc.rs`, adds all
menu/lifecycle cases to the current locations, and omits the lifecycle branch's duplicate
`service_public.inc.rs`. Capture privacy/cancellation and D3 substitution error contracts stay in
the shared error implementation. The menu action-telemetry helper preserves the existing typing
verification/successor telemetry semantics.

The replay also preserves RM-043's extracted `service_protocol.inc.rs`, `service_public.inc.rs`,
workflow routes, absolute-deadline transport and native mutation lock. Menu and lifecycle variants
are added to the current protocol fragment; no old inline protocol replaces the workflow variants.
Menu invocation and system actions participate in the same per-UID mutation lock, while menu and
system reads stay available. The lock must refuse before a callback or lifecycle-authority
consumption. The combined native-fixture E2E holds that lock from an external process, checks both
refusals and unchanged fixture state, then uses the same lifecycle authority after release.

Adding menu variants crossed the authored-file size limit in `lib.rs`. `RequestControl` moved
unchanged to `request_control.inc.rs`; it is still included in the same crate scope. No capture or
D3 implementation files changed.

The integration adds one native-fixture scenario to the lifecycle suite. A real menu list preserves
existing lifecycle authority; one menu invocation changes the window title; old window authority
then refuses, a fresh read authorizes raise, and the original foreground app is retained. The native
menu counter and production-socket receipts are saved in the existing private evidence artifact.
RM-025A capture implementation and RM-043 workflow/transport implementation files remain unchanged
from the new base. Static integration checks do not establish their runtime regression verdict.

## Central VM gate and verdict

The orchestrator built and gated this candidate in the test VM with the VM's existing grants,
through the shared lock. Reproduce the domain gate with:

```sh
"$HOME/Library/Application Support/macos-computer-use/e2e-lock.sh" \
  bun scripts/vm-e2e.ts run mcu-macos-27 rust-menus rust-system-lifecycle
```

Then cover the changed shared boundaries with `rust-foundation`, `rust-key-routing`,
`rust-focus-guard`, `rust-foreground-policy`, `rust-foreground-lease`, `rust-action-settle`,
`rust-engine-ipc`, `rust-engine-deadline` and `rust-engine-read-cancel`. Run `rust-workflows` and its
transport cancellation evidence against the retained RM-043 action-lock boundary. Retain `rust-capture`,
`rust-type-text-d3`, `rust-blocklist`, `rust-protected-target` and `rust-intervention` as main-contract
regressions, then run the remaining applicable central gate and performance matrix.

Required artifacts are the VM exchange `summary.json` and suite logs, menu `result.json`, and a
lifecycle `summary.json` with `expected:24`, `count:24`, `ok:true`. The canonical exchange above
contains both passing suite rows.
The lock-contention check additionally saves the before/after native fixture state under the
lifecycle artifact's `private/lock-contention.json`; the `action_busy` replies, and the
`operator_paused` replies sent while Pause and the lock holder overlap, are preserved in
`private/receipts.json`.
The [transport follow-up](rust-rm044-transport.md) requires staging its test-side client example
before VM sync and adds `private/rm044-transport.json`. Saturated menu/system cancellation and
lost/oversized native replies must pass with the same unmodified product binaries.

The final stable tree passes `bun run build`, `bun run check`, `bun run check:rust`, eval TypeScript,
workspace Rust formatting, fixture-safety and staged-size checks. Its staged public-client helper is
an arm64 Mach-O. Regression evidence passes blocklist, workflows, foundation, IPC, deadline,
read-cancellation, key routing, foreground policy/lease, action settle, capture, typed-text D3,
protected-target and intervention. Focus guard failed once in a grouped foreground run and passed
its isolated cold rerun at `16-33-09-623Z`; no RM-044 focus regression is claimed.

## Prerequisites and remaining limitations

The menu API is a migration MCP tool; lifecycle is still an engine-socket API. Production tool/schema
integration and compatibility belong to RM-080. The integration does not widen those surfaces.

All source limitations remain: menu traversal depends on AppKit's Apple-first menu layout, omits all
application-menu submenus and uses exact literal paths without atomic compare-and-press. System UI,
menu extras, notifications, Dock, Spaces, close, minimize, full screen, force quit, discard, document
open, reopen, app-name launch discovery and broader topology remain unsupported. Active-display
geometry checks are not a full Dock/notch/work-area model. Launch metadata is not code-signature
attestation, and public Workspace evidence cannot conclusively attribute a concurrent same-bundle
launch. See the domain docs for their complete bounds and uncertainty contracts.

Dedicated VM evidence remains missing for exact PID reuse, concurrent launch, launch cancellation
before the first PID is visible, helper failures, save sheets, slow app initialization and
multi-display arrangements. Focus enrollment requires an observed PID; a process first appearing
after a cancelled launch returns is outside that request's focus guard. These gaps must remain
visible through central review and cannot be treated as completed by this integration.

The lifecycle review fix starts exactly at integrated `11120d6`, keeps menu/transport code intact,
and adds a final launch checkpoint plus independently bounded passive AX workers. One integrated
scenario uses the native fixture to hold real AX replies and checks cancellation/deadline return,
mutation-lock release and absence of late actions. Retain `private/passive-ax.json` and
`private/geometry.json` alongside the summary and RPC receipts. Failure summaries now include
setup, assertion, transport and cleanup diagnostics. Activation's independent settled Workspace/AX
proof and cancellation in final launch filesystem validation remain explicitly unproven; no
product fault/synchronization hook was added to manufacture those races.
