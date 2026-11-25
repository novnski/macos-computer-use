# Structured app actions: Shortcuts, AppleScript and App Intents discovery

The native MCP tools run a user shortcut, run AppleScript against one named app, or read
which App Intents actions an app exposes to Shortcuts. The MCP host handles approval.
Explicit user blocklists and macOS Automation permissions still apply.
The Rust implementation lives in `crates/mcu-engine/src/structured_scripts.rs`,
`crates/mcu-engine/src/structured_shortcuts.rs`, and `crates/mcu-scripts`.

Items 2, 3, 19 and 31 changed after implementation (2026-10-17): the user decided that the MCP
client's approval is the only permission layer, so the separate scripting grant, the per-shortcut
consent targets and their sentinels were removed.

## Failure modes recorded during the October 2026 implementation

[Failure scenarios and fixture requirements](structured-actions-failure-modes.md).

## Historical Swift implementation

The following implementation notes describe the Swift worker used for the October 2026 runs.

- **Off the main thread.** `shortcuts`, `shortcut_run`, `app_actions`, `script_run` and
  `structured_cancel` run on the client's serve thread (`StructuredActions.response`, next to
  `Waits.response` in the daemon and stdio loops), so a 5-minute shortcut never blocks other
  clients. Main-thread state (consent, the menu-bar indicator, the activity timeline) is touched
  through `Waits.onMain`. MCP cancellation sends `structured_cancel {runIds}` on a side connection
  (like `wait_cancel`), so the session keeps its connection and its grants.
- **Consent.** `Consent.target()` maps `script_run` to its target app and `shortcut_run` to
  Shortcuts, both operation class input (`native/StructuredConsent.swift`); with app rules off
  every call is allowed. Invalid input and scripts the static check refuses produce no target, so
  with rules on they fail before any prompt. Right before a run the handler authorizes again,
  failing closed when no target resolves.
- **The Scripts helper.** `macOS Computer Use Scripts.app` (bundle ID
  `dev.novnski.macos-computer-use.scripts`, `LSBackgroundOnly`, its own
  `NSAppleEventsUsageDescription`) is built from `crates/mcu-scripts` into the worker's
  `Contents/Helpers` and signed before the worker (release builds sign it with the hardened runtime
  and `com.apple.security.automation.apple-events`). macOS attributes Screen Recording to the
  containing app for an app nested in another app's bundle, so the worker copies the helper to
  `~/Library/Application Support/macos-computer-use/scripts-helper/<hash of the worker path>/`,
  keeps it byte-identical to the embedded one and checks its signature before each run, then
  launches that copy through `NSWorkspace.openApplication` (new instance, not activated). The
  request (language, source, target PID and bundle ID, limits) and the reply are files in a private
  0700 directory under `~/Library/Caches/macos-computer-use/scripts/`, removed after the run.
- **The send procedure.** The helper compiles and runs the script with OSAKit
  (`OSALanguageInstance`) and installs `OSASetSendProc` on its component. Every Apple Event the
  script sends comes through it: the address is coerced to a PID (or compared by bundle ID or
  application URL); events to the granted app are checked with
  `AEDeterminePermissionToAutomateTarget(askUserIfNeeded: false)` (cached once authorized) and sent
  with `kAEDoNotPromptForUserConsent` and a timeout clamped to the time left; self-addressed events
  pass only for `log` (captured), `current date`, `random number` and `time to GMT`; everything else
  fails with errAEEventNotPermitted and is reported with its class and ID. The first event that
  reaches the target writes a marker file, which is how the worker reports `outcome: "unknown"`
  versus `"none"` after a timeout or kill.
- **Results.** Apple Event descriptors become JSON (text, numbers, booleans, lists, records with
  user-defined labels, dates as ISO 8601, `missing value` as null; other types as their display
  text or descriptor type), bounded by `maxOutputBytes`, alongside AppleScript's display text.
- **Shortcuts.** `/usr/bin/shortcuts list --show-identifiers` (and `--folders`, `--folder-name`) is
  parsed as `Name (UUID)` lines; runs use `shortcuts run <UUID> --input-path … --output-path …
  [--output-type …]` in a private 0700 temporary directory. A test worker on a private transport
  may get a fixture CLI with `--e2e-shortcuts-cli <path>` (`MACOS_COMPUTER_USE_E2E_SHORTCUTS_CLI`
  with test grants on); the user's worker never reads it.
- **Activity.** Runs are recorded in the timeline as `shortcut_run` / `script_run` with the
  shortcut's name or the app, the caller's `summary`, duration and error code; never script text,
  inputs or output.

## Native MCP interfaces

- `macos_shortcuts {action: "list", folders?}` → `{shortcuts: [{id, name, folder?}], folders,
  count, truncated}`.
- `macos_shortcuts {action: "run", name, text? | json? | files?, outputPath?, outputType?,
  timeoutMs?, maxOutputBytes?, summary?}` → `{status: "completed", shortcut, output: {kind:
  "text" | "binary" | "none", text?, truncated?, bytes, sha256, savedTo?}, stderr?, elapsedMs}`.
- `macos_shortcuts {action: "app_actions", app?, includeHidden?}` → without `app`, apps with App
  Intents metadata and their action counts; with `app`, `{actions: [{identifier, title,
  description, summary, opensApp, parameters}], appShortcuts, entities, format, howToRun}`.
- `macos_script {app, script, language?: "applescript", timeoutMs?,
  maxOutputBytes?, allowAutomationPrompt?, summary?}` → `{status, app, language, result: {value,
  text, truncated}, logs?, events: {delivered, refused, addressTypes}, automation: {status,
  prompted}, runner: {bundleId, path, pid, grants}, elapsedMs}`.
- `allowAutomationPrompt` left out uses the operator's default: `defaults write <worker bundle ID>
  AutomationPrompt allow` makes such runs ask macOS (for unattended machines whose own helper
  answers the prompt); unset, they never ask. `macos_permissions.automationPrompt` reports
  `allow` or `never`. Only the worker's persistent defaults count (launch arguments cannot set
  it) and no method changes it ([tool loop](tool-loop.md), section 11r).
- Native methods: `shortcuts`, `app_actions`, `structured_cancel` (ungated reads and the side
  channel), `shortcut_run`, `script_run` (operation class input when app rules are on).
- Codes: `shortcut_not_found`, `shortcut_ambiguous`, `shortcuts_unavailable`, `shortcut_timeout`,
  `shortcut_failed`, `structured_busy`, `script_target_refused`, `script_construct_refused`,
  `script_event_refused` (`details.reason`: `runner_command`, `other_app`,
  `standard_additions`), `script_compile_error`, `script_error`, `script_timeout`,
  `script_runner_failed`, `automation_permission_required` (`details.prompt` is macOS's question),
  `automation_denied`, `app_actions_unreadable`, and with app rules on the usual `consent_*` codes.
  Every failure carries `details.outcome` (`none` or `unknown`).

## When to prefer a structured action

A shortcut or script replaces a whole observe-click-verify loop when it covers the step: it does
not depend on layout, works with the app in the background and returns data instead of pixels.
Prefer it for reading or changing an app's data through its dictionary (Music, Mail, Notes,
Finder, Calendar, Reminders), bulk edits and anything the user already automated as a shortcut.
Stay with GUI control when the user asked to work in the window, when the result must be seen,
when the app has no dictionary for the step, or when the structured route is refused; never work
around a refusal. Mix both in one task: read with a script, act where only the GUI can, verify
with an observation. See `skills/macos-computer-use/SKILL.md` for agent guidance.

## Historical App Intents spike (macOS 27.0, Xcode SDK 27.0)

What a third-party process can reach without private API or prompts:

| Surface | Public? | What works | Used here |
| --- | --- | --- | --- |
| `shortcuts` CLI | Yes | `list` (names, identifiers, `--folders`, `--folder-name`), `run` by name or identifier with `--input-path` (repeatable), `--output-path`, `--output-type`; `view` opens the Shortcuts editor (takes focus); `sign` signs a `.shortcut` file. No subcommand lists a shortcut's actions, its input types, or the actions apps offer; creating or importing a shortcut needs the Shortcuts UI. An unknown name exits 1 with "Couldn’t find shortcut". | list, run |
| App Intents metadata | File format undocumented | Apps built with App Intents ship `Contents/Resources/Metadata.appintents/extract.actionsdata` (JSON, `version` 1, generator `xcode-tools`; `version.json` 3.0, tools 27A200c on this Mac): actions with identifier, title, description, summary format, parameters, `openAppWhenRun`, `isDiscoverable`, authentication policy and assistant schemas; entities, queries, enums and App Shortcuts (phrases, short titles). Plain file reads, no prompt. 21 apps on this Mac ship it (Notes: 51 actions, 47 discoverable, 3 App Shortcuts). | `app_actions` (read-only) |
| Invoking an App Intent | No | The AppIntents framework is producer-side: an app declares and performs its own intents. No public API lets another process perform them; only a shortcut that contains the action (run through the CLI) or the user through Siri, Spotlight or the Action button. | via `shortcut_run` |
| Spotlight entities | No cross-app read | `IndexedEntity`, `CSSearchableItem(appEntity:)`, `associateAppEntity` and the new macOS 27 `IndexedEntityQuery` index an app's entities into its own Core Spotlight index; `CSSearchQuery` searches the calling app's index only. Not implemented. | — |
| View annotations | No consumer API | The SDK's view annotation family is producer-side: AppKit `NSView.appEntityIdentifier`, `NSView.appEntityUIElementProvider`, `NSTableViewAppIntentsDataSource`, `NSCollectionViewAppIntentsDataSource` (macOS 15.4+), SwiftUI `.appEntityIdentifier(_:)` and `.appEntityUIElements(_:)`, `AppEntityUIElement`. The system's assistant reads them through private channels; the public HIServices headers define no Accessibility attribute for them. No symbol named "View Annotations" exists in the macOS 27 SDK; this family is the closest public API. Measured: a button with `appEntityIdentifier` and an `appEntityUIElementProvider` exposes exactly the same Accessibility attributes, parameterized attributes and values as an unannotated twin, so the annotations do not reach the public AX tree. | — |
| Other macOS 27 additions | Producer-side | `IntentResponseStream`, `LongRunningIntent`, the visual intelligence schema and the internal `_ModelDelegationIntent` (with a Shortcuts configuration) describe how an app's intents run; none lets another process call them. | — |

Spike evidence (scratch probes, not shipped): an OSA component's send procedure receives every
Apple Event of both AppleScript and JXA scripts (verified with self-addressed events only);
`tell current application to get name` and `delay` send none; AppleScriptObjC with `use framework`
calls Objective-C directly (no event), and without it sends `ascr/psbr`; JXA's `ObjC`, `$`,
`Library`, `Ref` and `__private__` globals are non-writable and non-configurable, and `Automation`
re-exports them. The helper nested in the worker bundle reported Screen Recording granted and
Accessibility not; the same signed bundle copied elsewhere reported neither. The probe sources
and the AX comparison are kept in `artifacts/structured-actions-annotation-spike-*`.

## Historical verification (macOS 27.0, Apple M3 Max, background only)

Suites now run centrally (orchestration protocol of 2026-10-17); these are this branch's own runs.

- `bun e2e/structured-actions.ts`, before the trunk merges (consent layer on, ad-hoc fixtures,
  2026-10-16T22:32Z): 100 passed, 4 failed (`artifacts/structured-actions-2026-10-16T22-32-13-171Z`).
  It showed an Apple Event to an unapproved target refused as `automation_permission_required`
  with nothing sent and no system prompt, and it found that the helper nested in the worker bundle
  reports the worker's Screen Recording grant. Fixed since: the relocated helper copy, the JXA
  check order, the activity check (a `js` cell timeout starts a new session) and a test variable.
- Same suite on trunk 90bd2f9 (app rules off, fixtures signed with `signForTests`,
  2026-10-16T23:14Z): 87 passed, 8 failed (`artifacts/structured-actions-2026-10-16T23-14-23-673Z`).
  The relocated helper reported neither Accessibility nor Screen Recording while the worker holds
  both; the screen watcher saw no permission, security or Gatekeeper window. The failures were
  suite bugs, fixed in the suite and not rerun here: `js` cells that started with a block (4), the
  test worker's invisible Apps view counted as a setup window (1), and the Automation steps (3),
  because macOS reported the Scripts helper as **authorized** for fixtures signed by the same team
  and delivered the event (status `not_determined` with ad-hoc fixtures). The suite now checks
  whichever path macOS reports.
- `bun e2e/consent.ts` on the same tree: 143 passed, 0 failed
  (`artifacts/consent-2026-10-16T23-14-45-959Z`). `bun run e2e`: passed
  (`artifacts/e2e-2026-10-16T23-16-19-666Z`).
- Spike probes: `artifacts/structured-actions-annotation-spike-2026-10-16T22-42-24Z`.

Round 3 checks (`bun e2e/structured-actions.ts`, run centrally): the helper copy's Info.plist
declares every usage description of item 32 and `LSBackgroundOnly`; `path to home folder` at top
level and in a tell block to the fixture, and `current date` with `offset` in a tell block, answer
(item 33); `application file`, `application file id`, `application processes` and `path to
application support` are never `script_target_refused`, while `tell application "Finder"` and a
bare `tell application process` still is, and scripts declaring `process`, `processes` or `file`
as a name (the review's `property process : "Finder"` / `application process of me` among them)
are `script_construct_refused`
(item 34); six scripts ending right at their 1 s timeout answer their value or the helper's own
`script_timeout`, never the worker's fallback for a missing reply, a timed-out script naming
`entire contents` points to Node's fs, and the next script runs (item 35). The `privacy_permission_required` mapping needs one of the five apps
refusing the helper, which on this Mac would mean scripting the user's Calendar or Contacts; it is
checked in the guests.

Not verified, and why:

- **A real shortcut run.** None of the user's 17 shortcuts was run: their actions cannot be
  inspected without opening the Shortcuts editor (`shortcuts view` takes the user's focus) or
  reading Shortcuts' private store (reading another app's container can raise macOS's "access data
  from other apps" prompt). The fixture CLI covers runs, inputs, outputs, timeouts and
  cancellation; the real CLI covers listing and unknown names.
- **Whether stopping the CLI stops the shortcut** inside Shortcuts' own runner: unknown, so
  timeouts and cancellations report `outcome: "unknown"`.
- **`allowAutomationPrompt: true`**: it shows macOS's prompt ("“macOS Computer Use Scripts” wants
  access to control “<App>”…"), which needs the user. Blocked by design in tests.
- **The refusal path on the current tree**: with team-signed fixtures macOS authorizes the
  helper, so only the first run (ad-hoc fixtures) exercised `automation_permission_required`; any
  other unapproved target would be one of the user's apps.
- **Pause, Stop all and per-app Stop during a run**: polled every 250 ms in code, not exercised.
- **Release signing** of the helper (hardened runtime, Apple Events entitlement):
  `scripts/release.ts` was not run.
