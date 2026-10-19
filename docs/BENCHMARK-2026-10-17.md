# Benchmark run, 2026-10-17

Main `db239d0` benched on public computer-use suites from MacArena UTM guests (macOS 15.6.1,
Apple Virtualization, 8 GB) on an Apple M3 Max host (macOS 27.0.1). The model is Claude Sonnet 5.5
through `eval/runner.ts`, with prompt caching, 15 steps per task (MacArena's own default) and the
server's default (core) tool profile.

## Where it stands (2026-10-19, afternoon: paused)

The user paused the loop on 2026-10-19 at about 15:45 (host time). Every VM is stopped. The loop
runs in long-lived headless lab VMs (AGENTS.md, "Benchmark loop"; docs/features/evaluation.md,
"Lab VMs"), with the user's VPN on. Every E2E suite and the speed bench run in the test VMs, never
on the host. UTM, `round.sh` and `verify.sh` are retired.

### Rounds so far

| Run | Main | MacArena | macOSWorld port | OSWorld port | Report |
|---|---|---|---|---|---|
| round 1 | `db239d0` | 8 of 49 | 68 of 138 run | – | `rounds/round-1` |
| round 2 | `0369e2b` | 14 of 49 | 29 of 45 run (stopped early) | – | `rounds/round-2` |
| round 3 | `38fee2c` | 15 of 49 (33% of 46 reachable) | 97 of 133 run (73%) | – | `rounds/round-3` |
| smoke-0 (lab, same product code as round 3) | `a8d9e98`/`d51089d` | 9 of 23 (round 3: 5) | 9 of 22 (round 3: 7) | – | `rounds/smoke-0`, `rounds/smoke-0m` |
| smoke-1 (round 3 fixes) | `6f91869` | 14 of 23 | 11 of 22 | – | `rounds/smoke-1` (25 of 45; round 3: 12) |
| round 4 (labs, all three suites) | `1e27fb3` | 25 of 49 (56% of 45 reachable) | 98 of 150; 22 ran behind a hung worker (item 83): 98 of 128 valid, 77% | 44 of 219; the last 26 ran on a locked lab (item 87): 44 of 193 valid, 23% | `rounds/round-4` ($55.98) |
| smoke-2 (round 4's failures, its 22 hung-worker tasks, 10 canaries) | `520e9a8` | 7 of 25 (2 of 20 failures fixed; canaries 5 of 5) | 21 of 27 (16 of 22 hung-worker tasks; canaries 5 of 5) | – | `rounds/smoke-2` ($6.71) |
| smoke-3 (OSWorld: round 4's 21 locked-lab failures and the 24-task sample) | `0dc22d5` | – | – | 15 of 40 (10 of the 21 locked-lab tasks; sample 8 of 24, round 4: 7) | `rounds/smoke-3` |

Smoke rounds use a task list (`--smoke`) with upstream's fixed delays at 30 %; they are for
iteration speed, not scores. In the lab a task takes 41 to 66 s of slot time (round 3, UTM clones:
96 to 117 s). Corrected for its infrastructure losses, round 4 would read about macOSWorld 114 of
150 (76 %) and OSWorld 54 of 219 (25 %), going by smoke-2 and smoke-3 on later builds.

### Branches and sessions

- Main holds everything that passed the gate: round 4's fixes, batch A (`e5b2135`), batch B and
  C (`3bc7391` merged as `720c2a6`: every suite, speed pooled PASS; items 93-96, 98, 99, 100/item 8,
  101-105), the batch C review fixes (`claude/batch-c` 8d53217, merged on its delta gate before the
  pause, main `bf796bd`), the lab fixes (locked screens, restored windows, the grader `python`) and the second
  OSWorld lab (`fb087a3`). `claude/batch-c2` points at the same commit as `claude/batch-c`.
- Open review findings on main (reviewer notes `review-batch-b-354cadd.md` and
  `review-batch-c-3bc7391.md` in the side-session notes):
  1. high, not started: after `native_exception` the worker recovers in-process (lock, read
     budget, activity, request state) but does not release held input, restart, or invalidate the
     used observation ID, and Waits.onMain bodies and StructuredActions are not wrapped. Planned:
     answer, release held input, restart the worker, keep the look gate armed, invalidate the ID;
     check that a retry after input gets `stale_observation` or `observation_required`.
  2. medium, partly done: a plain key runs only on a look the model saw, waits after a script, an
     opened document or a drop, and needs the focused window to be one the look showed. Not done:
     the focused element check (a field that takes focus inside the same window).
  3. low, not started: two item-105 edges (a title chord "[⌘S]" winning over the real ⌘S by
     menu order; a multi-stroke key without a title match reaching pressKey).
  4. low, not started: the active input tap times out during long LibreOffice typing
     (listen-only tap, needs measurement); the Users & Groups plain observe can come back empty
     right after activation (a brief AX-window wait).
- Merged over a failing speed gate, at the user's request before the pause: 8d53217 (main
  `bf796bd`) adds 1 to 5 tokens (about 0.01 %) to four Executor outputs (observe.default,
  observe.screenshot, screenshot, task.single-tools), the same in both rounds; every suite passed
  and the review said merge. Find the added text and trim it, or explain it here.
- Done in 8d53217: 101's pointer fallback hits only the element (non-empty on-display frame inside
  its window, enabled, hit test); a paired read's two tokens retire together; replies with
  non-finite numbers are written with nulls and counted; the intervention suite builds its
  fixture; blockers waits for the open panel's content.
- Speed gate: the fixer's phase timings show batch B's apparent slowdown was an order effect (the
  build benched first while the VM's load fell). When resuming, alternate which build benches
  first in each gate round.
- Fixer session `local_a829920f-c319-4d2a-a38f-090909d50c94` (paused, nothing uncommitted).
  Reviewer session `local_9aff9326-1f54-4d9b-a22d-7ce0220833bd` (idle). Deferred: item 97 (Qt
  activation), unbundled GTK.

### Machine state

- Every VM stopped. Tart VMs on the SSD (`~/.tart` links there): test VMs `mcu-macos-27` and
  `mcu-macos-27b`; labs `mcu-macarena`, `mcu-osworld` and `mcu-osworld2` (a clone of
  `mcu-osworld-golden` for full rounds), and the `*-golden` copies. The UTM bundles stay on the
  SSD as sources but are not started. Apple allows two macOS guests at a time.
- gvproxy v0.9.0 built from source at `~/.local/bin/gvproxy`.
- Operator scripts in `ops/`: `gate.sh` (touched suites first, the rest split over both test
  VMs, failures rerun and compared with main in `.claude/worktrees/gate-main`, `--since`
  deltas, `--speed-only`, a speed gate of 20 samples per run pooled over two rounds with a third
  round deciding, token breaches only when both rounds show them), `merge.sh` (takes a branch or
  a gated commit), `lab-round.sh` (a full round without `--one-slot` holds both test VMs' locks
  and uses `osworld2` once MacArena is done), `watch.sh`, `vmssh`, `perf-compare.sh`,
  `smoke-r3.txt`, `smoke-r4.txt`, `smoke-osw-r4.txt`, `osworld-sample.txt`,
  `vm-main-failures.txt` (marks, lease-video), `suite-times.txt`.
- The API key in `ops/secrets/anthropic-key` was pasted in chat: revoke it when benchmarking
  ends, and delete the file.

### Next steps

1. Bring the fixer back for open finding 1 (native_exception restart), then 2's element check;
   gate and review each handover as usual.
2. Run round 5 (`lab-round.sh round-5`, all three suites, about four hours on both slots) on the
   merged main; compare with round 4's corrected scores.
3. Triage round 5 and continue the loop.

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

### Found in round 3 (main 38fee2c)

55. **Calendar and Reminders scripts are denied without a prompt (-1743).** The Scripts helper
    (`dev.novnski.macos-computer-use.scripts`, background-only) declares only
    `NSAppleEventsUsageDescription`, so macOS denies its Calendar and Reminders access silently;
    all three Calendar tasks and the Reminders task failed. Status: fixed on branch
    `claude/benchmark-fixes-r3-e9ee94` (item 63). The source images now also hold the helper's Calendars, Reminders, Contacts,
    Photos, media and folder grants and Automation of the scripted apps, written offline like
    the SSH grants (from round 4).
56. **The model skips a step the task names and does not read back its result.** It worked out an
    average by hand although the task said to use the Calculator, and it created a Notes title by
    script without opening the note (Notes rewrote the HTML). Status: the eval prompt says it
    plainly from round 4; SKILL.md has the lines (item 74).

### OSWorld port (2026-10-18)

57. **The OSWorld port never ran.** MacArena's third suite (221 tasks) sets up and grades with
    upstream Python (`SetupController`, getters, metrics), which the runner could not run, so
    rounds 1 to 3 covered only MacArena and the macOSWorld port. Fixed on branch
    `claude/elastic-goodall-b3546c`: `run --suite osworld-port` runs upstream's own setup and
    `DesktopEnv.evaluate` on the host and replays their requests for upstream's guest server
    over the episode's SSH into that server's own code (docs/features/evaluation.md, "OSWorld
    port"). 220 of 221 tasks run. In guests with no agent, 41 tasks covering Chrome, GIMP,
    LibreOffice, OS and multi-app combinations ran every setup and grader. Three real episodes
    (Chrome, OS, Calc) were graded by the upstream grader: 2 passed, and the Calc task hit the
    step limit.
58. **An OSWorld-port grader passes with no agent.** `chrome/7b6c7e24` asks to delete Amazon's
    tracking data. Its getter reads Chrome's default profile while the task's Chrome runs with
    `--user-data-dir=~/user-data-dir`, so it never sees the cookies and an untouched guest
    scores 1. Status: skipped (`eval/osworld/unsupported.json`), not counted as a free pass.
59. **Chrome in the OSWorld image updates itself during an episode.** GoogleUpdater runs when
    Chrome starts; one no-agent episode's Chrome went from 139 to 155 when it was relaunched.
    Episodes can therefore meet different Chrome versions. Status: fixed in `7df15fa`:
    `prepare-base` removes Google's updater from the bases, so Chrome stays at the image's
    139.0.7258.155 from round 4.

### Found in round 3 (main 38fee2c), continued

Product issues from round 3's transcripts (runs A `macarena-run-2026-10-17T22-45-12-572Z`, B
`…22-45-31-299Z`, C `macarena-run-2026-10-18T00-06-42-532Z`). All fixed on branch
`claude/benchmark-fixes-r3-e9ee94`, not yet verified by the orchestrator's gate; details and E2E
checks are in docs/features/tool-loop.md, section 12, unless noted.

60. **A refusal that sent nothing used up its observation** (`stale_observation`, 14 calls in 11
    failed tasks; 92ee67c9 `shortcut_requires_foreground`, 2c38b942 `replace_unsupported`,
    efd1a2f9). A refusal whose message says nothing was sent (typed, pressed) now leaves the
    observation valid. Suite: batch ("a refusal that sent nothing keeps its observation").
61. **Stale IDs were explained wrongly or not at all** (258922d0 and efd1a2f9: a captureId's
    successful click called "failed (error)"; 305d182d: a captureId replaced by another action's
    next observation; 881123b1: a batch capture step's ID; 1dac89be: a display captureId). Every
    retired ID now says what used or replaced it and which ID to use; a batch leaves a replaced
    capture step's ID out of its result. Suite: batch ("stale IDs name what replaced them", the
    9-step batch).
62. **`macos_activate_app` left the app behind and said `dispatched`** (1d90419a graded not
    frontmost; 4fb31f99, 12c3de99, a1b99040). It now waits for a launch, falls back to
    Accessibility's frontmost attribute and the window server, answers `status: "frontmost"`
    only once the app stayed in front, else `activation_unconfirmed`; the focus guard keeps the
    agent's chosen app (focus-guard.md, item 15). Suite: agent-desk guard, foreground mode only
    (it takes the user's focus).
63. **Scripts helper usage descriptions** (item 55; automation_permission_required in 9 tasks).
    The helper declares Calendars (with full access), Reminders (with full access), Contacts,
    Photos and Apple Music usage descriptions; a -1743 from those apps after the Automation check
    passed answers `privacy_permission_required` with the permission to grant
    (structured-actions.md, item 32). Suite: structured-actions (the plist keys; the mapping needs
    one of those apps refusing, checked in guests only).
64. **The target check refused Finder's `application file`** (5457a409, 71479950). `application`
    followed by file(s), process(es), support or responses is not an application reference
    (structured-actions.md, item 34). Suite: structured-actions.
65. **`path to` was refused** (dcd13aac). Read-only Standard Additions (`path to`, `current date`,
    `random number`, `time to GMT`, `offset`, `ASCII character`/`number`, `round`) are answered
    by the runner, also inside a tell block (structured-actions.md, item 33). Suite:
    structured-actions.
66. **A script timeout left "The Scripts helper ended without a reply"** (b54a5de1; 670cda14).
    Cause: the helper's timer and the script could reply at once, and the loser exited before the
    reply was written. Fixed with a lock held for the write; a missing reply at the timeout is
    `script_timeout`; a timeout with `entire contents` names Node's fs, as the skill does
    (structured-actions.md, item 35). Finder itself stays busy after such a script; that is
    Finder. Suite: structured-actions.
67. **AXPress -25204 after a press that worked** (8887a199 batch failed; 2131d094 -25205; 9e632e2e
    -25200). A late press is dispatched but unconfirmed: a next observation when the app answers
    again (the dialog it opened listed), a batch `status: "unconfirmed"` that stops and keeps its
    final capture; -25205 is treated like -25200. Suite: batch ("a press that opens a dialog and
    answers late", fixture button "Dialog press").
68. **A capture racing a panel failed** (3a7c8361). A paired read retries whenever an attempt
    fits the budget and waits up to 3 s for a sheet, panel or window to settle. Suite: coherence
    (a fixture sheet filling in for 3.5 s).
69. **Qt dialogs could not be dismissed** (Anaconda 0/4: a08d4ef6, c377a2d0, d2b53cf2; item 46).
    From the transcripts: background Escape did close the sign-in dialog twice (the result said
    no change), and the dialog's window and a combo box's pop-up could not be captured
    (`wrong_window`): the window list held layer 0 only. Windows at the modal-panel and pop-up
    levels that Accessibility lists now count as the app's; `blocked_by_modal` names the
    dialog's window and, in a Qt app, says to look there after Escape. Suite: blockers (an AppKit
    alert run modally, foreground mode); no Qt app runs on the host, so round 4 shows the Qt
    case. Automatic foreground delivery was not added: Escape already reaches the dialog.
70. **The Dock could not be driven** (1dac89be, 5a6b33d6). Apps without Accessibility windows are
    observed through their own children, so Dock items are elements with AXPress and AXShowMenu;
    coordinate and screenshot refusals over the Dock say it has no window and point at its
    elements (system-ui.md). Pressing a Dock item needs the user's foreground policy (review of
    56dc0c8). Suite: system-ui (read-only observe and refusals; nothing pressed). Open: an item of
    a Dock item's menu (AXShowMenu, then Open or New Window) can still bring an app to the front
    under the `never` policy; only the Dock item press itself is gated.
71. **Slider values could not be set** (2c70d1c2, eac769c0). A slider takes a number; when AXValue
    is not settable it steps with AXIncrement/AXDecrement and reports the value read back
    (native-actions.md, section 10). Suite: batch (a fixture slider whose value is not settable).
72. **A captureId with screen points** (57d79cb5, 7bcb0652). The refusal gives the image size,
    pixels per point, the window's frame and the pixel a screen point names. Suite: batch.
73. **Unknown tool names** (`macos_key` 6372fce1, `macos_key_placeholder` bf14258a). Unchanged:
    the MCP SDK answers before any of our handlers, and a hint would need replacing its
    `tools/call` handler or patching a private table (tool-loop.md, 12i).
74. **SKILL.md** (item 56): do each named step in the app itself (899e5b70), open and read back
    what a script created (12c3de99, a1b99040, e4b774ef), `isFrontmost: false` means not in
    front, no `entire contents` walks, and the new codes (`privacy_permission_required`,
    `activation_unconfirmed`, batch `unconfirmed`).

### Found in the lab smoke rounds (smoke-0 on a8d9e98/d51089d, smoke-1 on 6f91869)

75. **A kill-switch VPN blocked every guest** (infrastructure). NordLayer's `includeAllNetworks`
    drops vmnet's bridge; rounds waited up to four hours. Fixed: lab VMs on gvproxy's userspace
    network (docs/features/evaluation.md, "Lab VMs").
76. **Two labs shared one MAC** (infrastructure, smoke-1). Tart reassigned the second VM's MAC,
    its guest missed gvproxy's static lease and SSH never connected. Fixed in `608494f`: a MAC per
    VM and a gvproxy config whose lease is the VM's own MAC.
77. **The soft reset missed apps in Utilities folders** (infrastructure, smoke-0, efd1a2f9): a
    Screenshot toolbar and alert from the previous task. Fixed in `c423592`.
78. **The labs lacked the Scripts helper's grants** (infrastructure, smoke-1, eac769c0, 92ee67c9:
    `automation_prompt_pending` for System Events). The labs were cloned from bases made before
    item 55's offline grants; `ops/grant-scripts-helper.sh` wrote them into the stopped lab disks
    and their golden copies.
79. **`macos_activate_app` only half-activates** (product, smoke-1, 1d90419a; likely 4fb31f99 and
    8887a199). It answers `status: "frontmost"`, and `lsappinfo` and NSWorkspace agree, but System
    Events' frontmost process (what graders read) stays the previous app. Open, parked
    (claude/activation-front; docs/features/tool-loop.md, 12c). What the OSWorld lab (macOS
    15.6.1) showed:
    - Trigger: the front app quits (the task setup kills it) or the session has just logged in.
      GetFrontProcess, CPSGetFrontProcess, `_SLPSGetFrontProcess` and NSWorkspace then name
      loginwindow (pid 155) on an unlocked screen, and System Events has no frontmost process
      (-1719). An activation the worker makes from there leaves System Events on Finder, and later
      worker activations stay stuck. From a state where an app is really active (`open -a
      Finder` over SSH first, or an app already running in the background), `activate` and a
      spawned `open -a` both move System Events.
    - Reads correct in the stuck state: NSWorkspace, `lsappinfo front`, the Process Manager and
      SkyLight front process, the system-wide focused application, the frontmost on-screen
      window, the activated app's own AXFrontmost (NSApp.isActive), and the keyboard: ⌘W sent as
      session-tap key events closed System Information's window while System Events said Finder.
      Users are not affected; graders that read System Events are.
    - Not moved by: `activate`, setting AXFrontmost, `_SLPSSetFrontProcessWithOptions` with the
      app's window, NSWorkspace.openApplication, `/usr/bin/open -a` spawned by the worker, one
      real HID click on the app's title bar, restarting System Events, and System Events' own
      `set frontmost of process … to true`. Activating Finder through the worker first did not
      clear it; `open -a Finder` over SSH cleared it once (E11) but not in two later tries by the
      orchestrator, nor did `tell application "Finder" to activate`.
    - Fixed alongside: confirmation by the app's own AXFrontmost (window server, then focused app
      as fallbacks), the AX global-timeout leak (system-wide element, since 32a30a6), LaunchServices'
      open last (no reopen event for windowless apps), and loginwindow, the screen saver and
      security UI are never brought forward (the lab locked during the experiments).
80. **Item 53 is still open** (product, 92ee67c9): typing into the Login Items "+" file chooser is
    refused as `security_dialog_protected`. Sent to the fixer.
81. **Automator 0/3 and Anaconda 0/2 in smoke-1** (product and model): tool friction in the
    transcripts (blocked_by_modal, wrong_window, replace_unsupported) and the Qt sign-in dialog.
    Sent to the fixer.
82. **Notes made by script fail graders** (skill, a1b99040, e4b774ef): graders expect the HTML
    Notes writes for typed text. Sent to the fixer as a SKILL.md change.

### Found in round 4 (main 1e27fb3) and its gates

83. **A hung worker poisoned 22 macOSWorld episodes** (product and infrastructure, round 4): a
    System Settings observe hit the 60 s worker timeout and the worker kept `action.lock` for over
    30 minutes, so the next episodes got `action_busy`. The lab's soft reset should have killed
    it but matched a wrong process name (`macOS Computer Use Worker`, not
    `macos-computer-use-worker`). Fixed: the worker stays answerable with slow apps and measures
    deadlines on uptime (`claude/worker-hang`, merged); the soft reset kills the right process
    (`eval/lib/lab.ts`).
84. **The gate counted missing suite results as passes** (infrastructure): when the second test
    VM could not start (two guests were already up), its suites left no results and the gate
    passed. Missing results now fail the gate, the second VM starts only in a free slot, and
    every suite has a 40-minute timeout that also stops its VM. Running the missed suites on main
    showed that ce90bad broke Go to Folder; fixed forward in `claude/go-to-folder-shape`.
85. **The speed bench in the VM** (infrastructure): it failed on `git rev-parse` (the VM's copy
    has no usable `.git`), started from a stale fixture state file, and 5 samples were too noisy
    for the 5 % rules. Fixed: the commit is "unknown" when git fails, the bench starts from a
    fresh state file, and the gate pools 20 samples per run over two rounds with a third round
    deciding. When main's own bench cannot run, the speed gate is reported unavailable instead of
    failing the candidate.
86. **Token counts wobble by one** (infrastructure, gate of c98dac2): main's own bench reports
    4514 or 4515 tokens for `task.single-tools`, so a one-round "≤ baseline" breach failed a
    candidate. Token breaches now count only when the same row fails in both rounds.
87. **The OSWorld lab came back locked** (infrastructure, round 4): the retry pass rebooted the
    lab from inside the guest (`shutdown -r`) and it came back with `IOConsoleLocked`, so the
    last 26 OSWorld episodes and the rerun of item 83's episodes failed every capture
    (`capture_timeout`, `display_not_found`) and activation. Even a cold boot of that disk stayed
    locked; a reset to the golden copy did not. Fixed (e76ab83): restarts are cold, from the
    host, and a screen still locked after the soft reset resets the lab to its golden copy.
88. **System Events reports a stale frontmost app** (product, parked with item 79): after the
    front app is killed, worker activations leave System Events' `frontmost` stuck on the old
    process, while keyboard focus is correct. Graders that read `frontmost` can misjudge; parked
    until a task fails on it.

### Found in smoke-2 (main 520e9a8: 52 tasks from round 4, 28 passed)

MacArena 7 of 25 (2 of round 4's 20 failures fixed, 5 of 5 canaries); macOSWorld 21 of 27 (16 of
the 22 hung-worker tasks, 5 of 5 canaries). Episodes: `macarena-run-2026-10-19T07-19-04-368Z`
(MacArena) and `macarena-run-2026-10-19T07-59-38-173Z` (macOSWorld).

89. **Restored windows and autosaves leaked between lab tasks** (infrastructure, 7b655b3b, d012561d,
    95575366): the soft reset kills apps with SIGKILL, so Preview reopened earlier tasks' windows
    and an autosaved "Untitled" document with its save sheet, which blocked the next Preview tasks.
    Fixed (a0b2fe8): the soft reset clears saved application state and autosave folders.
90. **A MacArena grader runs bare `python`** (infrastructure, 6b2f9a53): the image has only
    `python3` (which has PyPDF2), so a correct combined PDF scored 0. Fixed (a0b2fe8): a `python`
    link to `python3` goes last on the saved PATH.
91. **An upstream grader checks the wrong app** (unreachable, 450f6f33): the Contacts merge task is
    graded against `com.philipyoungg.session-setapp`.
92. **The OSWorld image lacks macOSWorld's "call him" reminder** (unreachable, 2f72dba5): Reminders
    is empty on fresh clones too (round 3).
93. **A refusal that sent nothing arms the look gate** (product, a08d4ef6): a click refused
    `blocked_by_modal` made the suggested Escape fail `observation_required`. Fixed (c1241ec): a
    refusal before anything is sent leaves the observation valid and arms no look gate, and a
    batch step refused that way counts as failed, not uncertain (blockers, "alert: a refusal that
    sent nothing leaves no look gate"; batch).
94. **An action screenshot's captureId is a dead ID** (product, 3c1ab04a): using it as an
    observationId gave `stale_observation`. Fixed (90bec07): a paired read registers its captureId
    like a `macos_screenshot`'s, so x and y are that image's pixels (native-actions, "an action
    screenshot's captureId authorizes a click in that image's pixels").
95. **`js` reports an error after acting** (product, 95575366): `setValue` changed the slider and
    then failed "Expected an integer element index", with an 11 KB tree in the error. Fixed
    (cbd8445): element indices may be digit strings, and a failed cell leaves its trees out and
    names what it sent before the error (runtime).
96. **An Electron paired read fails when the clicked control is replaced** (product, 5649b5ef):
    `observation_incomplete` from -25202 on vanished elements. Fixed (22b8cfc): an element
    destroyed during the read is left out (native-actions, "a paired read leaves out a control that
    vanished during it").
97. **Activation lost to a Qt app holding focus** (product, 5649b5ef, one case): Anaconda-Navigator
    kept keyboard focus. Sent to the fixer as low priority; open.
98. **The look gate's message blames a failure that did not happen** (product, 258922d0): after a
    working click whose screenshot observation was used up. Fixed (a3cbf38): the gate keeps why it
    was armed and its refusal says so, and a confirmed effect arms none (ax-actions, "the look
    gate's refusal names why the app needs a look", "a screenshot-ID click with a confirmed effect
    leaves no look gate").
99. **An app quitting mid-action is reported as a monitor failure** (product, 2c38b942; also
    035f41ba, 6f4073b8 in round 4): `intervention_monitor_unavailable` with "Restore Accessibility
    access". Fixed (a3cbf38): an app that quit is `app_terminated`, and an input tap macOS
    disabled is turned on again and reported as a gap in watching the user's input
    (native-actions, "an app that quits during a click is reported as terminated").
100. **System Settings ▸ Users & Groups still hangs Accessibility reads** (product, efddc032, the
     round 4 hang): every read times out at 60 s; screenshots work. Not reproduced in the test VM
     (macOS 27). A probe in the OSWorld lab (macOS 15.6.1) did: a plain observe saw an empty tree,
     and the paired one hung. The worker's main thread sat idle while its connection thread waited
     for the request forever, with AppKit's marker for an exception it swallowed on the main thread
     at the paired read's start: a request that raised an Objective-C exception never replied, and
     its cleanups never ran, so the action lock stayed held. The guest's log names it: "Invalid
     number value (infinite) in JSON write" while the paired read wrote its fingerprint, from an
     element whose frame was infinite (the native fixture's "NaN Pane" timed out at 60 s the same
     way). Fixed (batch C): non-finite frames are
     dropped, every reply is written NaN-safe, and each request runs inside an Objective-C `@try`
     that answers `native_exception` and releases the lock, read budget and activity
     (worker-health, "an element with a frame that is not finite hangs neither an observe nor a paired read", "a
     request that raises an Objective-C exception is answered and releases the lock and the read
     budget").
101. **AXPress unsupported fails the click** (product, 878dd2c5, -25205). Fixed (1a437b9): a click
     whose element refuses AXPress (-25200, -25205) is sent as a pointer click at the element
     (native-actions, "a click on an element that refuses AXPress lands with the pointer"), only
     where a hit test finds that element at its centre and it is not disabled (review of 354cadd;
     "a refused press on an element that another element covers keeps the refusal and clicks
     nothing", "… that is disabled …").
102. **Observation-free commands skipped the user's app rules** (product, review of 0d3c222):
     act's consent target came only from its observation, and an observation-free `macos_menu`
     invoke or `macos_press_key` names its app instead, so with app rules on (off by default and in
     the labs) a blocked app's menu command could run. The app it names is now the target, checked
     before any of its menus are read (066dbe2; consent suite, blocklist step).
103. **A plain key was refused right after a look** (product, found with item 98; smoke-3 refused 5
     of the first 18 OSWorld tasks: 0a2e43bf Return, fbb548ca Escape, 4127319a Terminal ctrl+c
     after a screenshot, 0810415c LibreOffice ctrl+2 after a menu command, c867c42d Thunderbird
     cmd+shift+b after only an activation). An observation-free `macos_press_key` that is no menu
     shortcut needed an observationId even when the agent had just looked at the app. It runs on
     the session's latest look taken after the app's last action (805d5e2, `usedObservation`);
     after any earlier look (a screenshot, an observe, an action's implicit or paired observation),
     with no unconfirmed action since, it runs on a fresh implicit observation (batch C). Only a
     look the model saw counts, never an implicit read; a script that ran, documents opened, a
     drop from another app or a focused window the look did not show make it stale, and the
     refusal names the retry (review of 354cadd; ax-actions, "a refused observation-free command's
     own read is no look for a plain key", "a plain key waits for a look when the focused window
     moved since the last one"; structured-actions, "a plain key after a script that ran waits for
     a look"). The look gate after an unconfirmed action stays (8472fece, cmd+h hid LibreOffice). ax-actions, "a plain key with only the app runs on the
     screenshot just taken", "a plain key after an earlier look and a confirmed action runs on a
     fresh implicit observation", "a plain key in a session that never looked at the app is refused
     before sending". c867c42d: the matcher read every menu within its budget and found no ⇧⌘B; that
     Thunderbird's Tools menu has no Address Book item and its Spaces toolbar binds Address Book to
     ⌃2, so ⇧⌘B is most likely not a menu shortcut there (AppKit's upper-case key equivalents
     match, "Upper Key Command"). Unconfirmed: no menu dump of that Thunderbird.
104. **A menu lookup that found nothing armed the look gate** (product, smoke-3 982d12a5 VS Code
     twice, a10b69e1 Thunderbird): `menu_item_not_found`, then the corrected path was refused
     `observation_required`. A lookup that presses nothing (no such item, ambiguous, protected,
     disabled, a submenu, an unreadable menu bar) is now a refusal that sends nothing and leaves the
     gate as it was (batch C; ax-actions, "a wrong menu path leaves the look gate as it was").
105. **VS Code's menu items with chords did not match their titles** (product, smoke-3 982d12a5):
     Electron writes a chord an NSMenu key equivalent cannot hold into the title ("Color Theme [⌘K
     ⌘T]"), so the path "Color Theme" was `menu_item_not_found`, and the plain key "cmd+k cmd+t"
     matched no shortcut. A path now names the item without the bracketed chord, and the chord is
     that item's shortcut for an observation-free key (batch C; ax-actions, "a menu path names an
     item without the chord its title carries", "a chord in a menu title runs as that item's
     shortcut without an observation").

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
- The rerun of round 4's 22 hung-worker episodes (`macarena-run-2026-10-19T05-53-58-269Z`, 3
  passed) ran on the locked OSWorld lab (item 87) and was discarded.
