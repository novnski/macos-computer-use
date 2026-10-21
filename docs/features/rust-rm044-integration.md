# RM-044 integration preparation

Status: integration candidate only. RM-044 remains open; no build or VM verdict is claimed here.

The prep branch starts at main `e3de385` and merges the complete reviewed chains:

- App menus: `0273665` → `a362064` → `4fe870e` from `codex/rm044-ax-system`.
- Lifecycle/windows: `1a6512f` → `bb8f3a5e` from
  `codex/rm044b-system-lifecycle-reviewfix-61`.

The menu merge is `469ac23`; the lifecycle merge is `96e38a5`. Both source heads remain ancestors,
so their reviews and follow-up fixes stay auditable.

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

Adding menu variants crossed the authored-file size limit in `lib.rs`. `RequestControl` moved
unchanged to `request_control.inc.rs`; it is still included in the same crate scope. No capture or
D3 implementation files changed.

The integration adds one native-fixture scenario to the lifecycle suite. A real menu list preserves
existing lifecycle authority; one menu invocation changes the window title; old window authority
then refuses, a fresh read authorizes raise, and the original foreground app is retained. The native
menu counter and production-socket receipts are saved in the existing private evidence artifact.

## Central VM gate

The prep session runs static checks only. The orchestrator must build and gate this candidate in
the test VM, with current candidate binaries and the VM's existing grants, through the shared lock.
Run the domain suites first:

```sh
"$HOME/Library/Application Support/macos-computer-use/e2e-lock.sh" \
  bun scripts/vm-e2e.ts run mcu-macos-27 rust-menus rust-system-lifecycle
```

Then cover the changed shared boundaries with `rust-foundation`, `rust-key-routing`,
`rust-focus-guard`, `rust-foreground-policy`, `rust-foreground-lease`, `rust-action-settle`,
`rust-engine-ipc`, `rust-engine-deadline` and `rust-engine-read-cancel`. Retain `rust-capture`,
`rust-type-text-d3`, `rust-blocklist`, `rust-protected-target` and `rust-intervention` as main-contract
regressions, then run the remaining applicable central gate and performance matrix.

Required artifacts are the VM exchange `summary.json` and suite logs, menu `result.json`, and a
lifecycle `summary.json` with `expected:22`, `count:22`, `ok:true`. Neither source branch supplied a
VM verdict for these slices. A static pass is not a native runtime result.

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
