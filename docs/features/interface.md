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
   own persistent defaults domain, like the foreground policy and app rules; MCP callers can read
   them (`feedback`) but only the Settings window changes them. A process running as the user can
   still run `defaults write`; that is not a security boundary (as documented for consent).
2. **Tests change the user's settings.** A test worker (private transport with `--activity-dir` or
   `--e2e-test-grants`) uses the `….worker.e2e` domain, never the user's. Suites clear it on exit.
3. **Reads on the action path.** Block-list and appearance checks read a cached copy refreshed on
   change notifications, never `cfprefsd` per request.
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
    It applies whether or not app rules (consent) are turned on.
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
21. **Animation cost.** The active pulse is one Core Animation layer on the status button, added
    when a task becomes active and removed when idle, paused, hidden or under Reduce Motion.
22. **Accessibility and tests.** Item titles stay what suites and VoiceOver use: "Pause computer
    use"/"Resume computer use" (the header row with the switch), "Stop all computer use", each
    app's name with "Stop using <App>" in its submenu, "Stopped by you", "Activity Timeline…",
    "Apps…". Custom rows draw their own highlight and answer Accessibility presses.
23. **Work while closed.** Nothing: rows are rebuilt on open from feedback state; while open one
    1 Hz timer in the common modes updates durations and activity.
24. **Durations.** Measured from a session's first action in each app; cleared when its task ends.

### Agent cursor (5B)

25. **Readability.** The tinted dart keeps a white rim and a dark hairline on any background; the
    label capsule uses glass on 26+, a material on 14/15, and contrast-checked text.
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
    once the window is still; a lost order is restored.
30. **Hidden, minimized, other Space, full screen, closed, quit.** The target is no longer on screen,
    so the shadow hides; a Space change hides it at once.
31. **After the task.** It goes with the session's cursor: turn end, Stop, Pause, idle limit, Stop
    using the app.
32. **Option.** On by default; Settings turns it off. Measurement mode never shows it.

### Timeline (7C)

33. **Tests and Accessibility.** The window keeps its title, the `activity.table` table, the
    `activity.count` label, filters, Export and Clear History; the overview sits above the table.
34. **Cost.** The overview is computed from the in-memory entries on reload (coalesced, as today),
    never per frame.

### Setup (2C)

35. **Behavior regressions.** The setup logic (live grant reads, capture confirmation, helper
    panel, browser states, readback) is unchanged; 2C adds the step sidebar, the looping scenes and
    the styling around the same controls, texts and buttons.
36. **Scene cost.** Scenes run only while the window is visible and not occluded, and hold still
    under Reduce Motion.

### App icon (1C)

37. **Older systems.** `actool` compiles `AppIcon.icon` into `Assets.car` and an `.icns`; macOS
    14/15 use the drawn fallback. When `actool` is unavailable (Command Line Tools only), the build
    falls back to the drawn `.icns` alone and says so.
