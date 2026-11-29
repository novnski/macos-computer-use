# Interface: Settings, menu-bar item, cursor, window shadow, Timeline, setup and icon

The user chose these designs from the Phase 1 gallery (`design/`): 1C app icon, 2C setup, 3C
Settings, 4B menu-bar icon, 5B agent cursor, 6C menu-bar menu, 7C Timeline. The user also asked that
the app an agent controls be marked by a soft shadow, never a border, that is part of that app's
window: never over other apps, following it when it moves, resizes, minimizes or hides.

The user's speed rule applies throughout: nothing on an action's path, animations on the GPU only
and stopped when idle, no work while the menu is closed, and no new on-screen notices.

## Failure modes, written before implementation

### Settings store

1. **A caller writes a setting.** No worker method writes a setting. Settings live in the worker's
   own persistent defaults domain, like the foreground policy and capture privacy; MCP callers can read
   them (`feedback`) but only the Settings window changes them. A process running as the user can
   still run `defaults write`; that is not a security boundary (as documented for consent).
2. **Tests change the user's settings.** A test worker (private transport with `--activity-dir` or
   `--e2e-test-grants`) uses the `….worker.e2e` domain, never the user's. Suites clear it on exit.
3. **Reads on the action path.** Block-list and appearance checks read a cached copy, never
   `cfprefsd` on the request: a read that finds it over a second old refreshes it in the background,
   and the Settings window updates it at once.
4. **Corrupt or foreign values** (a hand edit, an older or newer build). Unknown keys are kept,
   invalid values fall back to defaults, numbers are clamped, and lists are bounded (500 apps,
   1,000 sites).
5. **Two workers** (installed and a development build). Each reads the domain on change and at most
   once a second; the last writer wins, as for the other settings.

### Settings window (3C)

6. **Taking focus.** It opens only from the user's menu click (or ⌘, in the menu) and then
   activates the worker. The test path opens it behind every window without activation.
7. **Stale values.** It shows the stored values every time it opens and after any outside change.
8. **Work while closed.** The window and its preview are built on open and released on close; the
   preview redraws only when a setting changes and its only motion is a Core Animation ring.
9. **Launch at login fails** (unsigned or moved bundle, the user disabled it in System Settings).
   The switch shows the real `SMAppService` status and the error, never an optimistic value.
10. **Notifications.** Only one row: an off-by-default toggle and the worker's four positions.

### Block lists (no-prompt refusals)

11. **An approval prompt.** Never. A blocked app or site is refused at once with `consent_denied`,
    `details.reason` `blocked_by_user`, and a message that only the user can change it in Settings.
    It is independent of host tool approvals.
12. **Bypass by identity.** Apps match by bundle ID, else by executable path; the check runs on the
    resolved target right before dispatch (the consent authorization point), after the agent's
    observation, so a renamed window or a second instance is still caught. Categories (password
    managers and Keychain Access, finance, terminals and editors) use the existing category rules.
13. **Passive inventories.** App lists, Dock items and the display layout stay readable; acting on,
    observing or capturing a blocked app is refused. The worker's own UI stays refused as before.
14. **Websites.** The browser host reads the block list with the pause state it already polls and
    sends it to the extension, which refuses commands for a tab whose URL matches, refuses
    navigating or opening a matching URL, and refuses new commands once a controlled tab lands on
    one. Patterns: a host (`example.com` also matches `www.`), `*.example.com` for subdomains,
    an optional path prefix; scheme and port are ignored; IDNs compare in punycode.
15. **Old extension.** An extension without the policy message cannot enforce sites; the host then
    refuses every command for tabs it cannot check, with `extension_update_required`.
16. **Native views of a blocked site.** A native screenshot of a browser window does not know the
    tab's URL; the window is refused only if the browser app itself is blocked. Documented.

### Sounds

17. **Surprise noise.** Off by default; each event is chosen in Settings; test workers never play.
18. **Floods.** At most one sound per 0.5 s; events after a Stop are dropped.
19. **On the action path.** The sound is queued on the main queue after the reply.

### Menu-bar icon (4B) and menu (6C)

20. **Visibility.** Hidden while idle by default (as today; suites expect it); Settings can keep it
    shown. The icon still appears for any task or pause.
21. **Animation cost.** None: the icon is a static glyph per state. The 4B design's active pulse ran
    for a whole task and made the window server redraw the menu bar on every frame, which slowed
    every capture meanwhile (the first central pass measured screenshots 50 ms slower), so it was
    removed.
22. **Accessibility and tests.** Item titles stay what suites and VoiceOver use: "Pause computer
    use"/"Resume computer use", "Stop all computer use", each app's name with "Stop using <App>"
    in its submenu, "Stopped by you", "Activity Timeline…", "Capture Privacy…". Accessibility, VoiceOver and
    the keyboard press a view-based menu item without running its action (the first central pass
    found Pause pressed but not applied), so every command is a standard item: the 6C header row
    only shows the state. In the Rust app the agent rows are views too, and the app rows are standard
    items with a submenu and a tooltip: a subtitle would change the title Accessibility reads.
23. **Work while closed.** Nothing: rows are rebuilt on open from feedback state; while open one
    1 Hz timer in the common modes updates durations and activity. The icon's visibility changes at
    once (the action path reads it); its glyph and tooltip change once after the reply.
24. **Durations.** Measured from a session's first action in each app; cleared when its task ends.

### Agent cursor (5B)

25. **Readability.** The tinted dart keeps a white rim and a dark hairline on any background; the
    label capsule is a nearly opaque window-background fill with a hairline and label-coloured text.
    It is not glass or a live material: the cursor bobs while the agent thinks, and a backdrop effect
    would be sampled and blurred by the window server on every frame, slowing captures.
26. **Cost.** Drawing is static; thinking, press and ripple are Core Animation animations added on
    state change and removed when the cursor hides, is covered or idles; travel stays one animation
    after the reply.
27. **Size and labels.** Scale 0.75–1.75 and label mode apply on the next move; the panel resizes
    without moving the hotspot.

### Window shadow

28. **Over other apps.** The shadow panel is ordered directly below the target window, so every
    window above the target also covers the shadow, and it never draws over the target itself.
29. **Stale position.** A background check (only while a shadow is shown, 4 Hz) compares the
    target's bounds: a move or resize hides the shadow at once and shows it again at the new frame
    once the window is still; a lost order is restored. Each tick reads the window list once for
    every cursor, and an action whose shadow is already shown reads no window metadata for it.
30. **Hidden, minimized, other Space, full screen, closed, quit.** The target is no longer on screen,
    so the shadow hides; a Space change hides it at once.
31. **After the task.** It goes with the session's cursor: turn end, Stop, Pause, idle limit, Stop
    using the app.
32. **Option.** On by default; Settings turns it off. Measurement mode never shows it.
33. **Mistaken for a setup window.** The E2E screen watcher (`e2e/prompt-watch.ts`) reads no titles,
    and the shadow is a large layer-0 worker window like setup, Settings or Timeline (the first
    central pass flagged it in marks and cli). Its panel has sharing state none, which the watcher
    reads to list it with the cursor instead.

### Timeline (7C)

34. **Tests and Accessibility.** The window keeps its title, the `activity.table` table, the
    `activity.count` label, filters, Export and Clear History; the overview sits above the table.
35. **Cost.** The overview is computed from the in-memory entries on reload (coalesced, as today),
    never per frame.

### Setup (2C)

36. **Behavior regressions.** The setup logic (live grant reads, capture confirmation, helper
    panel, browser states, readback) is unchanged; 2C adds the step sidebar, the looping scenes and
    the styling around the same controls, texts and buttons.
37. **Scene cost.** Scenes run only while the window is visible and not occluded, and hold still
    under Reduce Motion.

### App icon (1C)

38. **Older systems.** `actool` compiles `AppIcon.icon` into `Assets.car` and an `.icns`; macOS
    14/15 use the drawn fallback. When `actool` is unavailable (Command Line Tools only), the build
    falls back to the drawn `.icns` alone and says so.

## Behavior

### Settings (3C)

**Settings…** (⌘,) in the menu-bar menu opens five pages under a segmented control:

- **General**: open at login (`SMAppService`, showing its real status), the menu-bar icon (while agents
  work, or always), the Stop shortcut, the one Notifications row (off by default, four positions),
  sounds (off by default; sound and events), bringing apps to the front (the existing foreground
  policy) and the live Accessibility and Screen Recording status with **Open Setup…**.
- **Appearance**: a preview stage, cursor size (0.75–1.75), colour (from the wallpaper, accent, per
  session), label (client, client and app, none), thinking animation, click ripples and the window
  shadow.
- **Blocked**: apps (drop, choose, suggestions), the password-manager, finance and developer-tool
  categories, and websites (`example.com`, `*.example.com`, `example.com/path`).
- **Activity**: this week's actions, sessions, refusals and storage, retention (1 day to 1 year),
  thumbnails, keep-display-on, **Open Timeline…**, **Export…** and **Clear…**.
- **Advanced**: version, the doctor command, the activity folder, approval ownership and **Capture Privacy…** and **Reset All
  Settings…** (the activity history is kept).

Interface settings live under `InterfaceSettings` in the worker's defaults domain
(`dev.novnski.macos-computer-use.worker`, `.e2e` for test workers); notices, retention, thumbnails and
display-awake stay in the activity `settings.json`; the foreground policy keeps its own keys.
`feedback.settings` reports them. "Activity Options" moved from the menu into Settings.

### Block lists

A blocked app (bundle ID, else executable path) or a blocked category is refused at the consent
authorization point, before dispatch, for observation, capture and action alike:
`consent_denied` with `details.reason` `blocked_by_user` and a message that only the user can change it.
There is no server app-approval layer. Websites are enforced by the extension (`extension/site-policy.ts`):
commands for a tab that shows or is loading a matching URL, attaching to it, and opening or navigating
to one fail with `site_blocked_by_user`. Extensions older than protocol 3 are refused while any site is
blocked (`extension_update_required`). A native screenshot of a browser window cannot know the tab's URL
and is refused only when the browser app itself is blocked.

### Cursor (5B) and window shadow

The cursor is a dart tinted with the session colour, a white rim and a dark hairline, with the client's
name in a static capsule (no glass or live material, so nothing is re-blurred while it bobs). Thinking
(bob and breathing), press and ripple are layer animations. `feedback.cursors[].scale` reports the size.

The window shadow is a soft shadow in the session colour around the window the session works in, drawn
by a click-through panel ordered directly below that window (`feedback.cursors[].shadow`: `visible`,
`targetWindowId`, `targetBounds`, `directlyBelowTarget`). While a shadow is shown the cursor monitor
runs at 4 Hz: a move or resize hides it until the window holds still, a lost order is restored, and it
hides with the cursor when the window leaves the screen (minimized, hidden, another Space), the task
ends, the user stops or pauses, or the cursor idles for 30 s.

### Timeline (7C) and sounds

The Timeline window shows today's actions per hour stacked by client, the most used apps and the recent
sessions above its filters and table. Sounds play on the chosen events (an agent starts using an app,
finishes, an action fails, a blocked app or site is refused, the user stops or pauses), at most one per
half second, never in a test worker.

### App icon (1C)

`assets/AppIcon.icon` (Icon Composer) is compiled by `actool` into `Assets.car` (`CFBundleIconName`);
`scripts/icon.swift` drew the same design into `AppIcon.icns` and the extension icons. Its last
callers left the build in `4dede4a5` and the script was retired; its bytes are at
`924eed525ae40b3a3940dcfb7afc16a08fdb4f2a:scripts/icon.swift`. No fallback runs when `actool` is
missing.

## Verification

`bun run e2e:interface` (`e2e/interface.ts`, fixture `e2e/InterfaceFixture.swift`) runs a private test
daemon, one MCP client and three background fixtures whose windows move, resize, cover, raise,
minimize and restore themselves from a control file. It checks:

- settings defaults in the `.e2e` domain, and that no worker method writes them;
- the cursor label and scale, the shadow for the target window, directly below it and matching its
  frame;
- the shadow after move, resize, cover, raise, minimize and restore;
- Settings honored: shadow off, scale 1.5, client-and-app label; the menu-bar icon while idle;
- the 6C menu titles (a state header, then Pause as a standard item without a subtitle, Agents, the
  app row with Stop using, Stop all, and Activity Timeline…, Settings…, Apps…, Permissions and setup…
  as standard items);
- a blocked app and the finance category refused at once with `blocked_by_user`, app lists unchanged,
  nothing delivered, other apps working, and the app usable again once unblocked;
- the Settings window opening behind on the requested page and closing; the Timeline overview count;
- the screen watcher: the shadow listed with the other windows (sharing state none), no worker window
  except the Settings and Timeline windows the suite opened, and no permission prompt;
- the user's frontmost app kept.

`bun e2e/rust-operator-ui.ts` (VM only) covers the production GPUI app through its real controls: the
status menu read over Accessibility and in pixels, Pause and Resume, Stop using one app with an
unrelated session still working, Stop all and the global ⌃⌥⌘. chord (Carbon `RegisterEventHotKey`, so
no grant is needed), the Sounds and menu-bar checkboxes, the Timeline, Capture Privacy, setup and Quit.
It retains its screenshots. Cursor panels have sharing state none, so they never appear in a capture;
their readback is `feedback.cursors`. A covered target keeps its shadow and only the cursor hides.

`bun e2e/browser-features.ts` checked that a blocked site is refused at once with `site_blocked_by_user`
while another tab works. That check is historical: it drove the browser scripting routes, which were
retired on 2026-11-25 in `4dede4a5` ([scope decision](../rust-migration/compact-1.0-scope.json)), and
its source is in Git at `12c4235db3d8bfa86fd92fdc458bf6ad66917c82:e2e/browser-features.ts`.
`bun e2e/setup-ui.ts preview` compiles the 2C setup window and the 6C menu
again (its harness was repaired: it no longer compiled on trunk). `bun e2e/activity.ts` and
`bun e2e/setup-ui.ts live` cover the cursor and menu contracts that did not change. The `live` mode
is historical: it built the Swift worker, whose sources are in Git at
`c7bb87d2ddc83566b4f98755865ab03b86f6a66c` under `native/`, and it no longer builds from this tree
([source inventory](../rust-migration/gate-2-swift-inventory.md)).

Not verified here (Phase 2 ran `bun run build`, `bun run check` and offscreen renders only, per the
orchestration protocol): every suite above runs centrally.
