# Onboarding audit — 2026-10-15

## Original implementation evidence

Inspected the installed `SkyComputerUseService` binary from Codex Computer Use.app.
SHA-256: ac8bfe406d01a7cb43f7550c080587ae3a5f404f82fa6dcc399bf72a85cd765d.
Research artifacts are kept locally in the git-ignored
`research/codex-cua-rea-20261015/` folder (see `research/README.md`).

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

Open setup by opening `build/macOS Computer Use Worker.app`, using its menu-bar
**Set Up Permissions…**, or running `bun scripts/permissions.ts --request`.
The read-only `macos_permissions` tool continues to perform only a status read.

## Follow-up implementation and verification

The later parity pass added the animated Settings accessory and reverse return,
Reduce Motion handling, an app icon, a Chrome row and setup page, live bridge
handshake checks, certificate signing, and a fixed installation path. The setup
window returns automatically when a real grant becomes available, including when
the user adds the bundle through Settings's Add picker. Existing grants are read
again on relaunch rather than persisted as unchecked success flags.

The old enabled switches were diagnosed as stale CDHash-based requirements from
ad-hoc builds. Their entries were replaced through System Settings with the
signed installed bundle. Screen Recording stayed enabled after Quit & Reopen;
Accessibility caused automatic return to setup with Done enabled. Subsequent
changed builds retained both grants. GUI/daemon startup now uses an ownership
lock and converges on one process.

Chrome onboarding was tested both in an isolated Chrome for Testing profile and
in the user's normal Chrome profile. Both the extension and native app confirmed
a live connection. Browser control and native input/screenshot suites pass.
The former 30-second JS timeout was exception routing inside Node's REPL; the
regression suite now checks ordinary errors, images, genuine hangs and recovery.

See [PARITY.md](PARITY.md) for reproducible evidence and remaining boundaries.
The actual cross-app drag/drop into System Settings is not yet certified; the
Finder/Add route and automatic permission recognition were verified live.

The final UI review corrected row-button alignment, helper text wrapping and
padding, and a race where status polling interrupted the helper's frame animation.
A real unfinished drag stayed pending. Restoring the Accessibility switch caused
the helper to disappear and the ready setup screen to return automatically.
