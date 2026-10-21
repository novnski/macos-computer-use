# Benchmark 2026-10-17 bug log: product and tool loop

## Bugs found while running it

Each entry says where it was seen, what happened and its status. Product bugs come first.

### Product

1. **macOS 15's Screen Recording confirmation went unnoticed.** After a grant, the first capture
   of a worker process raises "…is requesting to bypass the system private window picker…". On
   macOS 15 ScreenCaptureKit keeps working while it is unanswered, so no capture result showed
   it: setup said Ready, the keep-alive never engaged, and the user's Allow was lost whenever
   the worker exited first, so macOS asked again on the next launch. Every episode of the first
   MacArena run cloned a base where it was never answered, and the alert sat over the apps the
   agent drove (one episode's `macos_observe` was refused with `security_dialog_protected`).
   Fixed on branch `claude/capture-confirmation` (`a6389c5`): after a process's first
   successful capture the worker looks for a protected system alert naming it (1, 3 and 6 s
   later, off the request path, then every 2 s only while one shows); a showing confirmation
   keeps the worker alive, is reported as `screenCapture.confirmationShowing`, and holds setup on
   the Screen Recording step; setup raises the confirmation as soon as Screen Recording turns on.
   Verified on a fresh macOS 15.6.1 guest: the first capture reported the confirmation within
   2 s with the keep-alive pending, Allow cleared both, and after a reboot a capture raised
   nothing. macOS still asks about once a month by design; only Apple's
   `com.apple.developer.persistent-content-capture` entitlement (granted on request, meant for
   remote-desktop apps) removes that.
2. **A Screen Recording grant is not picked up until the worker restarts.** With the switch
   turned on while the worker ran, `macos_permissions` kept reporting `screenRecording: false`
   until the worker restarted (macOS offers "Quit & Reopen"; setup's own reopen relaunches the
   app, which shows setup again). Status: fixed on branch `claude/benchmark-fixes-7371d4`, not
   yet verified in a guest: a child of the worker reads the stored grant; setup reopens itself
   when it flips and nothing is in flight, and a refused capture answers
   `screen_recording_restart_required` and restarts the idle worker
   (docs/features/tool-loop.md, section 8).
3. **"Turn On…" for Screen Recording does not add the worker to the list.** On macOS 15.6.1 the
   Screen & System Audio Recording list stayed empty ("No Items") after the setup button opened
   it, so the worker had to be dragged in from the helper panel. Accessibility's "Turn On…" did
   list the worker. Status: changed on the same branch, not yet verified in a guest: "Turn On…"
   also queries ScreenCaptureKit's shareable content, which registers the app in the list.
4. **Stale observation ids cost the most steps.** In the 3-task pilot, 7 of 50 tool calls failed
   with `stale_observation`: the model clicked with the observation id it used one action
   earlier, and an action consumes its observation. A successful click answers with an effect
   summary ("AXButton \"Don't Check\" disappeared; a window closed") and `requiresObservation:
   true` but no new id. Expected: an action's result carries a fresh observation id with the
   changed elements, or the old id stays valid while the window is unchanged. Status: fixed on
   the same branch: a successful action returns the next `observationId`, with the elements it
   brought up (docs/features/tool-loop.md, section 1).
5. **App names that `macos_start_app` accepts fail elsewhere.** `macos_start_app {"app": "Visual
   Studio Code"}` succeeded, then `cua.getApp("Visual Studio Code")` returned `app_not_running`
   (the process is named "Code"); `macos_observe` worked only with the bundle id. Status: fixed
   on the same branch: running apps also resolve by bundle file name, `CFBundleDisplayName` and
   `CFBundleName` (section 4).
6. **A failed `js` cell carries the whole API guide.** An `app_not_running` error inside a cell
   came back with the 11.8 KB `cua` documentation (about 3,000 tokens). Status: fixed on the
   same branch: a failed cell carries a one-line pointer; the next successful cell gets the guide
   (section 2).
7. **Keyboard shortcuts in a background app fail with `foreground_required` even when the
   foreground policy is `always`.** The model retried through `js` with `app.activate()`.
   All 12 refusals in the runs passed `delivery: "foreground"`, whose message pointed at
   `macos_activate_app`, which the default profile does not publish. Status: fixed on the same
   branch: `delivery: "foreground"` runs as a foreground lease when the policy allows it and
   names `delivery: "background"` under `never` (section 6).
8a. **Our scripts helper asks per app, and the agent cannot see why it stalls.** The first
   time the agent scripts an app, macOS asks whether "macOS Computer Use Scripts" may control it.
   Until someone answers, the worker (correctly) refuses to act around the protected dialog, and
   the agent only sees `security_dialog_protected`. Expected: a specific error that names the
   pending Automation prompt and the app, and a line in the menu-bar panel asking the user to
   answer it. Status: fixed on branch `claude/benchmark-fixes-7371d4`: `automation_prompt_pending`
   names the app, and the menu-bar panel asks the user to answer the prompt (item T7;
   docs/features/tool-loop.md, section 9).
8. **App permission prompts stall tasks.** "“Visual Studio Code” would like to access the
   microphone" (raised by the app under test) stayed on screen; the tool never touches
   protected system UI by design, while screenshot agents click Allow. Status: by design for
   users; the benchmark reports such episodes separately.

### Tool loop (found in the valid run's transcripts)

Across 16 valid episodes, 62 of 248 tool calls (25 %) failed, 122 observe, screenshot or find
calls served 79 actions, and `macos_batch` was never called. Besides bugs 4 to 7:

T1. **A failed capture blocked every later `js` action.** "The last capture was not validated" came
    back 6 times in those 16 episodes, for `pressKey("escape")` as much as for coordinates. Fixed on
    the same branch: only coordinate input from the earlier image is refused (section 2).
T2. **`let app = …` in a second cell** threw "Identifier 'app' has already been declared" (3 times
    in the tool-call log). Fixed: top-level `let`, `const` and `class` are re-declarable (section
    2).
T3. **`macos_screenshot {app}` refused apps with two windows** (`window_required`, 5 to 7 times per
    run, mostly after a dialog or panel opened). Fixed: it takes the focused, else main window and
    lists the others (section 3).
T4. **`observation_incomplete` refused paired reads in most episodes** (8 in one of them): generic
    AX failures (`-25200`) of single attributes in Preview, TextEdit, Safari, Notes, Xcode and
    Finder, and every tree cut by the small `limit`/`depth` the model passed. Fixed: such failures
    count as absent attributes, and a tree cut by limit or depth is returned (with an extra
    secure-field scan); a tree cut by time still refuses (section 5).
T5. **`macos_batch` was never used.** The descriptions now say what it saves, and the skill shows a
    click, type, Return batch (section 7). Whether models use it shows only in a rerun.
T6. **`macos_screenshot` gets no new ID field.** The model observed with `limit: 2…5` just to get
    an ID for a coordinate click; a new field would grow the screenshot's text, which the perf gate
    keeps from growing. Its existing `captureId` works as an observation instead (item T8), and
    `macos_observe {includeScreenshot: true}` returns image and ID in one call, now also for
    truncated trees.
T7. **A pending Automation prompt looked like any protected dialog.** In episode 92ee67c9 macOS
    asked whether "macOS Computer Use Scripts" may control "System Events"; the script timed out
    twice (10 s, 60 s) and actions were refused with `security_dialog_protected`. Fixed on the same
    branch: such runs and refusals answer `automation_prompt_pending` naming the app, and the
    menu-bar panel asks the user to answer the prompt (section 9). Still by design: every System
    Settings sheet, including the Login Items file chooser the agent opened, counts as a permission
    decision.

T8. **Clicks from screenshots needed an observation and hand arithmetic.** The failure digests
    show `observationId: "x"` 7 times and repeated pixel-to-point conversions. Fixed on the same
    branch: a window screenshot's `captureId` authorizes one action at that image's pixel
    coordinates (section 10).
T9. **Smaller loop costs** (section 11): `app_not_running` for installed apps now names
    `macos_start_app`; Safari resolves by name on macOS 15; refusals no longer name tools the
    default profile hides (`macos_activate_app` was called twice and not found); a trailing
    newline in a one-line field presses Return. Contacts 554ef923 is not a typing problem: the
    model reported that the Contacts app had no cards and Export vCard stayed disabled.

T10. **macOSWorld Finder tasks used the whole budget** (1020ae86, 505021cd). The agent read files
    by opening them in TextEdit, cmd-clicked through the diagnostic `backgroundModifier` and
    dragged files in the background. Changed on the same branch: `macos_click`'s `key` is
    documented as the held modifier, and the skill gives a one-script Finder recipe and reading
    files with Node's `fs` (section 11e). `replace_unsupported` in Automator's script editor is a
    correct refusal (no readable value to check); its message names insert mode.

T11. **macOSWorld media tasks spent their steps opening the file** (QuickTime e2a6a1ac, VLC
    bb36c34e: the Open panel, Go to Folder, searching). Changed on the same branch:
    `macos_start_app` takes `open: [paths]` and opens them in the app in the background
    (section 11f). The rest of batch 02's errors (`window_required`, `stale_observation`,
    `observation_incomplete`, `foreground_required`, `observationId: "x"`) came from main
    db239d0 and are fixed on this branch.

T12. **macOSWorld batch 03** (same branch): A to D were already fixed (T9, T2, the observationId
    message, the `macos_find` message). New: `macos_start_app "Finder"` resolves while Finder runs
    (it is outside the application folders), and the screenshot toolbar is reported as
    `system_capture_toolbar` instead of a permission prompt, still never operated (section 11g,
    11h).

T13. **macOSWorld batches 04 and 05** (same branch): B, G, H and I were already fixed (re-declarable
    cells; the js capture block is gone and its coordinate refusal names `app.getScreenshot()`;
    `delivery: "foreground"` runs as a lease; `shortcut_disabled` names that route). New: line
    breaks into AppKit text areas are typed with the Return key (Notes Title, E, section 11i;
    to confirm in a guest), and AXPress no longer times out after the effect check's 0.5 s (F,
    section 11j).

T14. **macOSWorld batches 06 and 07** (same branch): `observation_incomplete` from `AXActions`
    `-25200` in System Settings, stale IDs after actions, `foreground_required` and re-declared
    `js` names were already fixed (T4, T7, T9, T2), and so were scaled-screenshot coordinates
    (T8: a captureId takes pixel coordinates). New: `cua` actions follow a control SwiftUI
    re-numbered between two reads (section 11l), and `outside_app_window` names the app under the
    point, such as the Dock (11m). The two `js` results flagged as errors had thrown after
    printing (`observation_incomplete`), so the flag was right.

T15. **The core profile could not bring an app to the front** (macOSWorld batches 08 and 09:
    frontmost-window graders, System Settings ignoring background clicks). On the same branch:
    `macos_activate_app` is in the core profile (still refused unless the user's policy allows
    it); background input that changed nothing says some views need the app in front and names
    `delivery: "foreground"` and `macos_activate_app`; and `includeScreenshot` that cannot pair
    its image returns the tree alone (sections 11n-11p). The stale IDs and Dock drags in batch 08
    were already covered (T7, section 11m).

T16. **Round 2, batch 01** (same branch): an operator default `AutomationPrompt allow` for
    unattended script runs (11r); paired reads accept changes in volatile values only, for apps
    like Xcode that never stop updating status text (11q); the skill says a request that names
    no app means the app in front, with the result in the app (11s).

T17. **Round 2, batch 02** (same branch): a top-level `return` in a `js` cell works again and
    gives the cell its value, with declarations still repeatable (505021cd's "Illegal return
    statement", a regression from T13's rewrite; 2d); a no-effect AXPress in a Qt app names a
    coordinate click at the element's center, and Qt pointer input asks for a screenshot
    (Anaconda Navigator c377a2d0, cf866135; 11t); `blocked_by_modal` names Escape and the close
    button when no button dismisses the dialog (Anaconda's sign-in prompt; 11u); the `macos_wait`
    and `macos_start_app` refusals name their field, and `open` takes `file://` URLs (d2b53cf2;
    11v). The VS Code step cost (e889968b) needed no change.

T18. **Round 2, batches 03 to 05 and the 549 KB cell** (same branch): a `js` cell's text is
    capped at 24 KB with a note, and `app.getPixel(x, y)` reads a colour without decoding PNGs
    in the cell (5d72e772; 2e); a regular app's unreadable menu bar is waited for and no longer
    called absent (Preview 6b2f9a53; 11w); an observe or screenshot that names no window waits
    for the app's first window and falls back to the tree (Obsidian, Keynote; 11x); a script's
    `activate` is skipped instead of failing the script (Keynote 00b5dad9; 11y); menu paths
    accept a stray trailing ellipsis and list the level's items (Preview 95575366; 11z); a
    reused observation ID's refusal names the action that used it and its successor, which now
    leads the result (Obsidian dc6870aa, Shortcuts 2131d094; 11aa); the skill says to use the
    app or method a task names and to drag selections corner to corner (899e5b70, d012561d).
    The repeated `automation_permission_required` (6 episodes) needs T16's
    `AutomationPrompt allow` in the guests. The `macos_key` call is unchanged (11aa).

T19. **Round 2, batches 06 and 07** (same branch): System Settings file choosers are ordinary UI
    (92ee67c9; 11ab); `js` coordinates survive changes that move nothing until the agent sends
    input (Automator 2c38b942; 11ac); paired reads wait for a settling UI and try again
    (System Settings 385645e8, Automator 89d5a9b2; 11ad); a batch target resized in place is
    accepted (Chrome beec16eb; 11ae); `open` takes web pages for browsers and Settings links
    (11af); -1743 from a script is `automation_permission_required`, and an Option alternate no
    longer makes a menu path ambiguous (Calendar 1de17bab, Keynote 3b6fddf4; 11ag). The skill
    says to copy from the source and to check the output before DONE (a8d64db5, 2c38b942).
    The Contacts merge (450f6f33) is a model outcome, unchanged.

T20. **Round 2 report, the rest** (same branch, from eval/rounds/round-2/report.md): the `await`
    SyntaxError (554ef923, ddba99e4) was the same `return` regression as T17 and passes with it
    (now in runtime.ts); `cua.runScript` starts an app that is not running, as `getApp` does
    (`js:app_not_running`, 7 tasks; 11ah); a refused AXPress names a coordinate click (Contacts
    9e632e2e; 11ai); "Rename Group" (bf14258a) gets the menu's items (11z). Left as they are:
    `observationId: "x"` placeholders (the schema refusal already says to observe first), and
    Notes' View items disabled in the background (the refusal explains it).
