# Onboarding audit — 2026-10-15

## Original implementation evidence

Inspected the installed `SkyComputerUseService` binary from Codex Computer Use.app.
SHA-256: ac8bfe406d01a7cb43f7550c080587ae3a5f404f82fa6dcc399bf72a85cd765d.
Research artifacts are outside this repository in
`/Users/iulian/workspace/scratch/codex-cua-rea-20261015/`.

- `PermissionCatalog` describes ordered rows, title/subtitle, row icons, icon frame sizes and supplemental permissions.
- `PermissionWindowController` accepts custom requests, button titles, skip/close callbacks, a pending-grant timeout and status provider. It tracks System Settings observation tasks and can refresh existing rows.
- `PermissionViewState`, `PermissionRowRegistry`, `PermissionActionLocation` and transition-source probes connect row locations to the Settings accessory transition.
- `SystemSettingsAccessCoordinator` tracks the active permission, a drag continuation, accessory window and forward/reverse transition session. The binary contains `waitForUserToDragAppToSystemSettings()` and `requiresUserDragAndDrop`.
- `SystemSettingsAccessoryWindowView.DraggableApplicationView` implements mouseDown, drag-start/end callbacks, pasteboard data provision, acceptsFirstMouse and appearance changes. Its methods occupy 0x100f71878–0x100f71b4c; the preceding implementation slice was decompiled with Ghidra. The class is an actual macOS drag source, not just an image resembling one.
- Separate `ChromeExtensionPermission`, screen-capture authorization validation and permission outcome types exist. Their existence does not prove their precise runtime flow.

Evidence: `onboarding-symbols.txt`, `all-symbols.txt`, `onboarding-strings.txt`,
`onboarding-drag-decompiled.json`, `onboarding-mousedown.json`.
Decompilation of stripped Swift yields incomplete pseudocode; symbol/selector findings
are distinguished from behavior observed on screen. No original runtime is needed by
this implementation.

## Implemented independently

- Native AppKit setup window with separate Accessibility and Screen Recording rows.
- Direct Privacy & Security links and per-row native permission requests.
- Exact standalone bundle file-URL drag, copy operation, accessible description and first-click handling.
- Finder fallback selecting that same bundle.
- Live status refresh, bounded pending wording and Done disabled until both checks pass.
- Set Up Later, reusable window, timer cleanup on close, and menu-bar setup entry.
- Direct GUI launch opens setup; explicit --stdio preserves the MCP transport path.
- Screen Recording restart guidance. Opening Settings or completing a drag never counts as a grant.

Open setup by opening `build/Desktop Use Worker.app`, using its menu-bar
**Set Up Permissions…**, or running `bun scripts/permissions.ts --request`.
The read-only `desktop_permissions` tool continues to perform only a status read.

## Validation and limits

`bun run build` and `bun run check` passed. Native visual and accessibility readback
confirmed the window, disabled Done state, pending timeout, drag source label and
Finder selection. Evidence is saved under `artifacts/onboarding-20261015/`.
The actual drag into System Settings and permission acceptance have not been
verified end to end. macOS permission changes are left to the user.

The required full `bun run e2e` was run. It failed at the compatible `js` call
combining pressKey/paste/getAXState with a 30-second runtime timeout; see
`artifacts/e2e-2026-10-15T16-11-51-728Z/result.json`. This is not a passing E2E
result and does not establish full feature parity. An earlier run also timed out
on screenshot capture. Neither uncertain action was automatically replayed.

## Remaining differences

- No animated morph/anchoring to the System Settings window, reverse transition,
  or protection against automated Settings termination during setup.
- Chrome extension installation/connection still uses the existing installer;
  it is not represented as a verified row in this native window.
- No exact copy of the original artwork, typography, assets or supplemental rows.
- The build is ad-hoc signed. A stable signing identity and stable installation
  location are needed before promising permissions survive updates. Cached grants
  and current-process permission checks may disagree after rebuilding.
- Relaunch is guidance, not an automatic restart of an active agent session.

Repeatable UI check: build; open the app; verify both rows against
`bun scripts/permissions.ts`; select Show in Finder and check the selected bundle;
close/reopen setup; confirm Done is disabled while either live check is false.
Do not revoke real permissions merely to exercise missing-permission states.
