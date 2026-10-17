# Benchmark run, 2026-10-17

Main `db239d0` benched on public computer-use suites from MacArena UTM guests (macOS 15.6.1,
Apple Virtualization, 8 GB) on an Apple M3 Max host (macOS 27.0.1). The model is Claude Sonnet 5.5
through `eval/runner.ts`, with prompt caching, 15 steps per task (MacArena's own default) and the
server's default (core) tool profile.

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
   app, which shows setup again). Status: open; setup could reopen itself when the switch flips.
3. **"Turn On…" for Screen Recording does not add the worker to the list.** On macOS 15.6.1 the
   Screen & System Audio Recording list stayed empty ("No Items") after the setup button opened
   it, so the worker had to be dragged in from the helper panel. Accessibility's "Turn On…" did
   list the worker. Status: open.
4. **Stale observation ids cost the most steps.** In the 3-task pilot, 7 of 50 tool calls failed
   with `stale_observation`: the model clicked with the observation id it used one action
   earlier, and an action consumes its observation. A successful click answers with an effect
   summary ("AXButton \"Don't Check\" disappeared; a window closed") and `requiresObservation:
   true` but no new id. Expected: an action's result carries a fresh observation id with the
   changed elements, or the old id stays valid while the window is unchanged. Status: open.
5. **App names that `macos_start_app` accepts fail elsewhere.** `macos_start_app {"app": "Visual
   Studio Code"}` succeeded, then `cua.getApp("Visual Studio Code")` returned `app_not_running`
   (the process is named "Code"); `macos_observe` worked only with the bundle id. Status: open.
6. **A failed `js` cell carries the whole API guide.** An `app_not_running` error inside a cell
   came back with the 11.8 KB `cua` documentation (about 3,000 tokens). Status: open.
7. **Keyboard shortcuts in a background app fail with `foreground_required` even when the
   foreground policy is `always`.** The model retried through `js` with `app.activate()`.
   Status: open.
8a. **Our scripts helper asks per app, and the agent cannot see why it stalls.** The first
   time the agent scripts an app, macOS asks whether "macOS Computer Use Scripts" may control it.
   Until someone answers, the worker (correctly) refuses to act around the protected dialog, and
   the agent only sees `security_dialog_protected`. Expected: a specific error that names the
   pending Automation prompt and the app, and a line in the menu-bar panel asking the user to
   answer it. Status: open.
8. **App permission prompts stall tasks.** "“Visual Studio Code” would like to access the
   microphone" (raised by the app under test) stayed on screen; the tool never touches
   protected system UI by design, while screenshot agents click Allow. Status: by design for
   users; the benchmark reports such episodes separately.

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
    DHCP lease; preflight still said GO. Status: open.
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
    it and got "Tool macos_activate_app not found". Status: sent to the fixer.
27. **`js` cells share one top-level scope.** A second cell's `const r` failed with "Identifier 'r'
    has already been declared". Status: sent to the fixer.
28. **A placeholder observation id gets a schema error.** With no id at hand the model passed
    `observationId: "x"` and got "expected string to have >=36 characters", which does not say to
    omit it or to observe first. Status: sent to the fixer.
29. **`macos_find` refuses an unfiltered listing** ("Supply role, title, value or text") without
    pointing to `macos_observe`. Status: sent to the fixer.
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

### Runs discarded

- The first full MacArena run (11 episodes, 2 passed) was stopped: its base had an unanswered
  Screen Recording confirmation and a System Settings window left from the manual grant, and
  every episode started from that. The base was cleaned (confirmation answered once, windows
  closed, clean reboot) and the suite restarted from scratch.
- The second full run (16 episodes, 2 passed) was stopped when a grader's Automation prompt
  showed that setup and grading stalled (bug 20). The base was rebuilt from a fully granted image
  and the suite restarted again.
- The first parallel macOSWorld runs (12 episodes) were discarded for bug 23 and restarted.
- The second parallel macOSWorld attempt (8 episodes) was discarded for bug 25; both halves were
  restarted on separate bases.
