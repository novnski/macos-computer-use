# Benchmark 2026-10-17 bug log: round 4, smoke and discarded runs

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
