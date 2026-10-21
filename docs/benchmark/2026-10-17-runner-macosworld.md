# Benchmark 2026-10-17 bug log: runner and macOSWorld

### Eval runner (`eval/`)

9. **Readiness checks called a tool the default profile hides** (`macos_permissions`). Fixed in
   `0263a40`: they use a separate full-profile connection; the model keeps the default profile.
10. **The SIP message asked for an impossible rerun** (`prepare-base` refuses an existing base).
    Message fixed in `0263a40`. Superseded: worker grants can now be written into a stopped
    guest's disk from the host (see 15), so no manual step remains.
11. **The IP fallback cannot read UTM's files** (macOS refuses reads of UTM's container). It
    works only while `utmctl ip-address` answers. Status: fixed with `--vm-dir`, where the runner
    reads the VM's own config.
12. **The download instructions write into UTM's container**, which macOS refuses. Images now
    live in `~/Library/Application Support/macos-computer-use/eval/staging/` and are opened in
    place with `open -a UTM`. Status: open (docs/features/evaluation.md).
13. **Preflight misses a VPN that blocks VM networking.** With NordLayer connected, guests got no
    DHCP lease; preflight still said GO. Cause: NordLayer's profile sets `includeAllNetworks` (a
    kill switch), so macOS drops the guests' traffic on the vmnet bridge (bootpd never starts) and
    `excludeLocalNetworks` does not cover that bridge; bridging the guest over Wi-Fi gets no lease
    either. Fixed in the runner: preflight reads the connected VPNs' profiles and says NO-GO with
    the reason. The guests themselves need that VPN setting off, or the VPN disconnected.
14. **The macOSWorld port ran on the wrong image.** MacArena's README pairs OSWorld and macOSWorld
    tasks with `osworld.utm`. Fixed in `9164fa1`: each suite has its own base.
15. **Grants needed a person.** The MacArena image runs with SIP on and grants nothing to SSH, so
    the worker's permissions needed an admin authentication in the guest. A stopped guest's ASIF
    disk can be attached on the host and the worker's TCC rows written into its Data volume;
    a base prepared that way passed the readiness check with no manual step. Status: works as a
    script; to fold into `prepare-base`.
16. **Unanswered system dialogs were invisible to the results.** Fixed in `9164fa1`: each episode
    checks `macos_blockers`; a system dialog before the task is an infrastructure failure, one at
    the end is listed in the episode and the run summary.
17. **The base check compared whole commits**, so every eval-only commit forced a new base and
    its grants. Fixed in `76a9ca5`: it compares the server source tree and the worker build.
18. **Staging into the guest can be silently incomplete.** On a second base, `rsync` (the host's
    openrsync) exited 0 but left 135 of 2,941 `node_modules` files and no worker app; a rerun
    copied everything. The MacArena base was checked (2,941 files, worker present). Status:
    open; staging should verify file counts.
19. **The tool-call log keeps only the first text item of an error**, which was the
    "[untrusted data]" flag; the model saw the full error. Fixed: the log keeps every text item
    (up to 1,000 characters).

20. **Task setup and grading stalled on permission prompts.** All 49 MacArena tasks script apps
    with AppleScript over SSH (`sshd-keygen-wrapper`), for 21 apps from Notes and Contacts to
    Obsidian and OBS. The image grants SSH nothing, so setup and graders stopped at "wants access
    to control Notes" or "would like to access your contacts" and a correct episode could grade as
    a failure. MacArena's own provider runs `vm_files/allow_permission.py` to answer such prompts,
    but it needs Accessibility, which SSH lacked, so it could not have worked either. Fixed: the
    base image now holds, written offline, Accessibility, Full Disk Access and PostEvent for
    SSH, Automation for each scripted app, and Contacts, Calendars, Reminders, Photos and Media
    access; every episode also starts upstream's helper (`4404e68`). Checked on the base:
    AppleScript to Contacts, Calendar, Reminders and Notes answered with no prompt, and the
    helper answered the Screen Recording confirmation on its own.
21. **Four scripted apps are not in the image.** Keynote, Numbers, Pages and LibreOffice tasks
    cannot pass for any agent on the published MacArena.utm (Xcode is there, as
    `Xcode_16.4.app`). Status: noted per task; the agent correctly reports the app missing.
22. **MacArena's auto-allow script times out.** `allow_permission.py` walks every process's
    windows through System Events; with a few apps open each pass hit its 5 s timeout, so a
    "macOS Computer Use Scripts wants access to control System Events" prompt stayed up and
    blocked an episode. Fixed in `6aaa345`: `eval/lib/guest-allow.js` reads the window list every
    0.5 s and asks System Events only about the processes that present permission prompts; it
    answered an Automation prompt in under 2 s. Episodes that ended with a dialog are rerun.

23. **SSH sessions went to the wrong guest.** The host's `~/.ssh/config` sets `ControlMaster
    auto` for every host, keyed by user@host. Episode clones reuse addresses with new host keys,
    so with two runners in parallel, sessions went to a stale master of a deleted guest or to the
    other runner's guest, and the guest server exited when its stdin closed: 4 of 6 parallel
    macOSWorld episodes lost their MCP connection. Fixed in `afb1e3c` (`ControlMaster=no`,
    `ControlPath=none` on every runner ssh). The sequential MacArena run had no lost connection.
24. **The runner kept no guest server logs.** Fixed in `616e302`: `server-stderr.log` per episode.

25. **Parallel clones shared a MAC address.** `utmctl clone` keeps the base's MAC, so two
    runners' episode guests got the same DHCP address and reset each other's connections
    (server-stderr.log: "Connection reset by peer"). MacArena's own provider gives each clone a
    random MAC. Worked around by giving the second runner its own base (`osworld-mcu-base-2`,
    built from a copy with a new MAC); fixed with `--vm-dir`: the runner
    clones the bundle itself and gives each clone its own UUID and a random MAC.

### Found in the macOSWorld run

26. **The core profile points to a tool it hides.** The click and key `delivery` option says
    "foreground needs macos_activate_app", which the core profile does not list; the model called
    it and got "Tool macos_activate_app not found". Status: fixed on branch
    `claude/benchmark-fixes-7371d4` (descriptions and refusals name only published routes; item T9).
27. **`js` cells share one top-level scope.** A second cell's `const r` failed with "Identifier 'r'
    has already been declared". Status: fixed on the same branch (item T2).
28. **A placeholder observation id gets a schema error.** With no id at hand the model passed
    `observationId: "x"` and got "expected string to have >=36 characters", which does not say to
    omit it or to observe first. Status: fixed on the same branch: the refusal says where IDs
    come from and to observe first, and a screenshot's captureId now works as one (item T8).
29. **`macos_find` refuses an unfiltered listing** ("Supply role, title, value or text") without
    pointing to `macos_observe`. Status: fixed on the same branch: the refusal names it.
30. **The runner called an unknown tool's error "effect unknown".** A call to a tool the profile
    hides was reported as "failed or timed out; its effect is unknown"; nothing ran. Fixed: the
    runner now says nothing was done.
31. **The bases reopened eight apps at every boot.** Base preparation shut the guests down
    gracefully while apps were open (the grant checks script Notes, Contacts, Reminders and the
    iWork apps), so loginwindow's relaunch list held Calculator, Keynote, Pages, Numbers, Notes,
    Reminders, Contacts and Music. Every round-1 episode started with Calculator in front, Music's
    notification request in the corner and the rest opening during the first seconds of the task.
    The published osworld.utm has an empty list. Fixed: `prepare-base` quits the apps and clears
    the list before it stops a base, and each episode records `appsAtStart` in setup.json.
    Round-1 scores therefore come from a dirtier start than the published images; round 2 starts
    clean.
32. **Typed text with newlines skips a rich-text app's own formatting.** `macos_type_text` of
    "My Journey\nDay 1" into a new Notes note did not give the first line Notes' Title style
    (`<h1>`), which typing by hand does; the grader checks for it, so a correct-looking note
    scored 0. Status: sent to the fixer.
33. **AXPress error -25204 is reported as a failure.** The code usually means the app answered
    late, not that the press failed; the model spends a step observing each time (4 episodes).
    Status: sent to the fixer.
34. **The `js` capture check names no remedy.** "The last capture was not validated. Read fresh
    state before acting." does not say which call validates. Status: sent to the fixer.
35. **The screen-capture toolbar is classified as a permission prompt.** QuickTime's New Screen
    Recording bar (`com.apple.screencaptureui`) is refused as `system_permission`. Status: sent
    to the fixer (low priority).
36. **The core profile has no way to bring an app to the front.** `delivery: "foreground"`
    answers `foreground_required` ("call macos_activate_app"), and menu shortcuts in a background
    app answer `shortcut_disabled`, but the core profile hides `macos_activate_app`. The model
    called the hidden tool in 4 episodes, and a bullet-list task failed on it. Same root as 26.
    Status: sent to the fixer. Item 32 also failed with `textRoute: "keys"`, so it is not
    about the text route.
37. **A task that logs the user out cannot run.** macOSWorld's "Log in to the system" setup
    logs out, so no GUI session exists for the worker and the episode ends as infrastructure.
    Screenshot agents type at the login window over VNC; this server works inside a user session
    and does not drive the login window. Counted as a failure; not chased.
38. **Clicks in a background System Settings window are dispatched but do nothing, silently.**
    In "Change the system to dark theme", an element click and a coordinate click on the
    "Appearance" search result both left the pane on General (the results drawn inactive), and
    neither result said so. `macos_start_app` does not bring the app forward and the core profile
    cannot (36), so one-toggle System Settings tasks ran out of steps. This likely explains most
    of the sys_and_interface failures. Status: sent to the fixer.
39. **An observation with a screenshot fails as a whole when the pairing misses.**
    `observation_incomplete` with no AX error at all; the same observation without the
    screenshot worked a moment later. Status: sent to the fixer.
40. **Correct background work fails graders that read the frontmost app.** Many macOSWorld
    graders read `window 1 of (first application process whose frontmost is true)`. Four
    episodes ended with the right window open (Voice Memos' About window, a private Safari window
    on the requested page, Maps settings, Font Book's Klee preview) behind another app and scored
    0; in one the model tried to bring Maps forward with the hidden `macos_activate_app`. Of the
    first 126 episodes, 18 had such a grader: 13 passed, 5 failed with DONE and 5 ran out of
    steps. This makes 36 the largest single fix for this suite. Status: sent to the fixer.
41. **Stopped VMs left their UTM windows on the host.** UTM keeps a window per VM after it stops,
    so each prepared base left a window with a play button, and `utmctl` calls relaunched UTM's
    library window. Fixed: the runner closes a VM's window when it stops it and starts guests with
    `--hide`. Images moved to an external SSD (`--vm-dir`) because the clones filled the Mac's disk.

### Found in round 2 (main 0369e2b, guests on the SSD)

42. **Unattended runs cannot script an app the first time.** `cua.runScript` now refuses with
    `automation_permission_required` unless the call passes `allowAutomationPrompt: true`, and tells
    the model to ask the user. In the benchmark nobody answers, so every first script against an
    app fails; in round 1 the prompt appeared and the guest helper allowed it. Status: sent to the
    fixer (an operator default next to `ForegroundPolicy`).
43. **A constantly updating app fails every action.** In Xcode, five actions in a row failed with
    `observation_changed` while the app indexed. Status: sent to the fixer.
44. **The model does not treat the frontmost app as the task's context.** Two tasks that name no
    app were set up in Script Editor; the model used VS Code in one and answered in chat in the
    other. Status: sent to the fixer (SKILL.md); the eval prompt says it from round 3.
45. **Regression: a `js` cell cannot `return`.** Since cells allow repeated top-level declarations,
    `return await cua.runScript(...)` fails with "Illegal return statement". Status: sent to the fixer.
46. **Clicks in Anaconda Navigator (Qt) report success and change nothing.** All five Anaconda tasks
    failed behind its sign-in dialog and on clicks without effect. Status: sent to the fixer.
47. **The runner skipped upstream's input files.** MacArena tasks can list `pre_upload_files`,
    which the harness copies into the guest after `pre_command`; the runner ignored them, so the
    Preview task's PDF was missing and the model rightly reported it. One MacArena task uses them.
    Fixed: the runner streams each file over the episode's SSH (a command line would hit SSH's
    256 KB packet limit) and logs it in setup.json. The bundle osworld-src2 was deleted (random MACs
    made it unnecessary).
48. **`macos_observe` with no window id fails with `wrong_window` after an app swaps windows.**
    Obsidian (vault picker to vault) and Keynote (new document) both hit it; Obsidian failed both
    of its tasks. Status: sent to the fixer.
49. **A script's `activate` is refused even under the `always` foreground policy**
    (`script_event_refused`), although `delivery: "foreground"` is allowed. Status: sent to the
    fixer.
50. **A `js` cell's text output has no cap.** One cell wrote a PNG screenshot out as 549 KB of
    text (the model wanted pixel colours); that call alone cost about $0.65 and the episode hit
    the runner's $0.75 cap in 6 steps. Status: sent to the fixer (cap the output, offer a pixel
    colour read).
51. **The runner sent an error result with an image, which the API rejects.** A failed call that
    returned a blocker's screenshot was sent with `is_error: true`; the API allows only text there,
    so the episode ended as infrastructure. Fixed: such a result goes as a normal result that
    starts with "Tool error". Item 32 (Notes title) passed in round 2.
52. **An Automation denial surfaces as a generic `script_error`.** Calendar scripts failed with
    "Not authorized to send Apple events to Calendar" instead of `automation_permission_required`.
    Status: sent to the fixer.
53. **A System Settings file chooser is refused as a permission decision.** The Login Items "+"
    open panel was classified as a protected sheet. Status: sent to the fixer.
54. **`macos_start_app` refuses System Settings deep links** (`x-apple.systempreferences:`) as
    relative paths. Status: sent to the fixer.
