# Focus guard

The focus guard is always on while any agent session is active. A session becomes
active with its first native operation on an app (observe, action, capture, start,
activate, browser or Agent Desk), and every app touched that way is a target. The
guard turns off when the last session ends (`turn_ended`, client disconnect), and on
Stop or Pause. There is no opt-in. The code is in `native/FocusGuard.swift`.

When a target becomes frontmost, or the active Space changes, without recent
physical input from the user, the guard activates the app that was in front before.
Activating that app also returns the user to its Space, including a full-screen one.
The next successful native result of each affected session reports
`target_self_activated` or `space_switch_reverted` under `focusGuardEvents`.
`desktop_feedback` includes the guard's state under `focusGuard`.

## Failure modes (written before implementation)

1. **Target self-activation** (LaunchServices open with activation, `NSApp.activate`,
   AX) without user input. Re-activate the previous app and restore its key window.
   Report `target_self_activated` with `restored`, `method`, `keyWindowRestored`,
   `previousWindowOnScreen` and `revertMs`.
2. **Space switch** away from the user's Space (for example out of a full-screen
   video) without user input. If a target is now in front, re-activate the previous
   app. If the user's app is still in front but its focused window is no longer on
   screen right after agent work, raise that window. Report `space_switch_reverted`.
3. **The user switched on purpose.** A click, a modifier key (Command-Tab,
   Control-arrows, Spotlight) or a trackpad gesture in the last second means the
   user caused it. Nothing is reverted; `target_activated_by_user` is reported.
4. **The agent asked for it.** `desktop_activate_app`, or native `focus_guard`
   `{action: "allow", app, seconds?}` before an intended foreground operation, allows
   that app for 3 seconds (`target_activated` with `by: agent`).
5. **A typing user must stay protected.** Plain key presses are not counted as a
   switch, so focus taken while the user types is still given back. Trade-off: a Shift
   press in the last second counts as a modifier key and skips one revert.
6. **Launching a target from Spotlight or another launcher** with Return, more than a
   second after the shortcut, looks like self-activation and is reverted. This is a
   known limitation; switching with a click or Command-Tab is respected.
7. **Ping-pong** with an app that keeps activating itself. After 3 reverts of one
   target in 10 seconds the guard stops and reports `target_activation_loop`.
8. **macOS ignores the public activation request** (cooperative activation). Fall
   back to the AX frontmost attribute, then the private
   `_SLPSSetFrontProcessWithOptions` (isolated in `FrontProcess`; `status` reports
   `frontProcessFallback`). If all three fail, report `restored: false`.
9. **No previous app**, or it quit. Report `restored: false, reason: no_previous_app`.
10. **The guard's own revert** posts activation and Space notifications. A 1.5-second
    incident window folds them into the same event, so the guard never fights itself.
11. **Notifications arrive while a request runs.** Observers use no queue, so they
    run on the posting main thread, also inside a request's nested run loop. Follow-up
    checks use common-mode timers and never spin inside a notification.
12. **The user's window order.** Only the user's own focused window is raised, and only
    when it is no longer on screen.
13. **No new permission.** Physical input comes from HID-state counters
    (`CGEventSourceSecondsSinceLastEventType`): no event tap, no Input Monitoring
    prompt, no key identity retained.
14. **Lifecycle.** "Stop using <app>" and app exit remove that target. Stop and Pause
    clear the guard. The guard ignores the worker's own windows.

## Verification

```sh
lockf -t 5400 -k ~/Library/Caches/desktop-use-mcp/e2e-suite.lock bun e2e/agent-desk.ts guard
```

Guard mode creates no virtual display and launches both fixtures with `open -g -n`.
It checks that the guard is idle before any session, on for every observed target
without opt-in, tracking the user's frontmost app as the app to restore, and off after
`turn_ended`. It also checks that background observation keeps the user's app in
front, that no event fires without an activation, and that no test app took the
user's focus. With `DESKTOP_USE_E2E_FOREGROUND=1` it also has the activator fixture
take focus and checks that the guard reverts it, and that an activation requested
through `desktop_activate_app` is not reverted. The Space-switch path is not
automated yet; it needs a full-screen Space owned by a stand-in for the user's app.
