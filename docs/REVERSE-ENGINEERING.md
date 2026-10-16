# Binary research provenance

The reference was the locally installed `SkyComputerUseService` in Codex Computer
Use.app, SHA-256 `ac8bfe406d01a7cb43f7550c080587ae3a5f404f82fa6dcc399bf72a85cd765d`.
Research inputs, symbol dumps, binary slices and Ghidra output are kept in the
git-ignored `research/` folder (see `research/README.md`). They are never
committed, packaged or loaded by this server.

Named symbols and focused decompilation established these reference behaviors:

- Synthetic app focus and PID-local AppKit activation/key-focus notifications.
- Mouse window routing, click count, held keys and coordinate conversion.
- Agent cursor path and window ordering relative to the controlled app.
- Per-task menu activity lifetime and browser tab activity/cleanup behavior.
- Catalog-based permission rows, pending-state tracking, custom request outcomes,
  action-source locations, draggable app views and Settings accessory transitions.

The follow-up audit resolved `PermissionWindowController.refresh` at
`0x1001e09ac` to its branch target `0x1001e0360` and decompiled the 1,128-byte body.
It iterates catalog entries, calls its status provider, and updates state. Swift
metadata remains partially stripped, so numeric status values are not assigned
meanings without independent evidence. The implementation here polls real macOS
status and returns to setup only after a grant is observed.

`ScreenRecordingPermission.validateAuthorization` at `0x100f57380` branches to
`0x100f58c5c`; its 388-byte body was separately decompiled. It inspects a window list and
filters dimensions before returning a result; the stripped slice alone does not
establish all of its permission-state semantics.
Slice hashes and address ranges are in `permission-refresh-provenance.json`.

The app's independent signing fix follows Apple's designated-requirement model:
[Inside Code Signing: Requirements](https://developer.apple.com/documentation/technotes/tn3127-inside-code-signing-requirements).
The false timeout diagnosis was reproduced against Node's default evaluator;
[Node REPL documentation](https://nodejs.org/dist/latest/docs/api/repl.html)
describes its domain-based exception routing. A small compatibility adapter
bridges that error path into MCP and is exercised through a real MCP client.

Runtime independence is a hard constraint. The implementation imports public
platform frameworks, Node/Bun packages and its own sources; it never starts or
connects to the reference service.

## Feature sweep and independent additions, 2026-10-16

The expanded local audit is in `research/feature-audit-20261015/REPORT.md`, with
a machine-readable feature ledger, source/binary provenance, decompilation
indexes, failed-function assembly fallbacks and repeatable scripts. It covers
seven executable components, four shipped JavaScript packages, installed
extension versions and selected host modules. The embedded Node REPL JavaScript
was extracted as source, with binary offsets and hashes, and used to understand
the execution boundary and completion lifecycle.

The portable additions are independent implementations described in
[BROWSER-API.md](BROWSER-API.md). Research inputs remain ignored and are neither
imported nor included in the build. Decompiler output, public API presence and
passing fixture tests establish different kinds of evidence; the ledger keeps
their limits separate. Native user-intervention handling, coherent paired
state/screenshot capture, pasteboard-read acknowledgement, host approval policy,
audio and lock-screen integrations are explicitly accounted for without a blanket
parity claim.

## Durable feature and address index

The committed [research map](research-map/README.md) accounts for all 220 audited
features and all 20,176 selected native addresses, including selection ancestry,
recovered entries, call edges, pseudocode/assembly locations, binary hashes,
implementation hints and unresolved cases. It distinguishes 89 direct native
feature links from symbol-derived hints; it does not claim every runtime helper
was semantically ported. [Follow-ups](research-map/FOLLOWUPS.md) record the separate
session gateway, concurrency/Stop evidence, UI state flows and remaining limits.
Regenerate metadata with `bun scripts/export-research-map.ts` when the ignored
snapshot is available. No reference code or local handoff is committed by that
exporter.
