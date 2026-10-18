# Focus guard

The focus guard is always on while any agent session is active. A session becomes
active with its first native operation on an app (observe, action, capture, start,
activate, browser or Agent Desk), and every app touched that way is a target. The
guard turns off when the last session ends (`turn_ended`, client disconnect), and on
Stop or Pause. There is no opt-in. The code is in `native/FocusGuard.swift`.

The guard never undoes the user's own switch. It acts only when a target becomes
frontmost, or the active Space changes, while the worker is dispatching a launch,
input or AX action to that target or within `agentCausalSeconds` (3 s) after it.
The user must also have given no deliberate input in the last second. The guard then
activates the app that was in front before.
Activating that app also returns the user to its Space, including a full-screen one.
The next successful native result of each affected session reports
`target_self_activated` or `space_switch_reverted` under `focusGuardEvents`.
`macos_feedback` includes the guard's state under `focusGuard`.

The guard watches app activation and Space changes, not ordinary window stacking.
A background click can raise a target window over the user's window without changing
the frontmost app. This was reproduced on macOS 14 during the
[2026-10-17 audit](../AUDIT-2026-10-17.md), and remains an open limitation. Agent Desk
separates target windows onto another display; a passing Agent Desk run does not prove
that background clicks preserve stacking on the user's display.

## Failure modes (written before implementation)

1. **Target self-activation caused by the agent** (an "Open in app" button the agent
   pressed, a launch the agent started) without user input. Re-activate the previous
   app and restore its key window.
   Report `target_self_activated` with `restored`, `method`, `keyWindowRestored`,
   `previousWindowOnScreen` and `revertMs`.
2. **Space switch** away from the user's Space (for example out of a full-screen
   video) without user input. If a target is now in front, re-activate the previous
   app. If the user's app is still in front but its focused window is no longer on
   screen right after agent work, raise that window. Report `space_switch_reverted`.
3. **The user switched on purpose.** Two rules keep the user's own switches:
   - **No agent action in the window.** Without a launch, input or AX action to that
     target in flight or in the last 3 s, the activation is the user's, whatever input
     produced it: keyboard-only switching, Spotlight, Raycast, Alfred, Terminal
     `open -a`. It is recorded as `target_activated_by_user` with
     `reason: no_agent_action_in_window` and not reverted. Reads (observe, capture)
     open no window.
   - **Deliberate input.** Even inside the window, a click, a modifier key
     (Command-Tab, Control-arrows, Spotlight), a trackpad gesture, or Return, Enter or
     Space in the last second means the user caused it (`target_activated_by_user`
     with the `input` kind).
4. **The agent asked for it.** `macos_activate_app`, or native `focus_guard`
   `{action: "allow", app, seconds?}` before an intended foreground operation, allows
   that app for 3 seconds (`target_activated` with `by: agent`).
5. **Typing.** Letters are not counted as a switch, so focus taken right after an agent
   action while the user types letters is given back. Trade-off: Shift, Space or
   Return in the last second counts as deliberate input and skips that revert.
6. **Key detection without a tap.** Return, keypad Enter and Space are detected by
   polling key state every 20 ms while the guard is on. A tap shorter than one sample
   can be missed. `status` reports `listenEventAccess` for diagnosis.
7. **Ping-pong** with an app that keeps activating itself. After 3 reverts of one
   target in 10 seconds the guard stops and reports `target_activation_loop`.
8. **macOS ignores the public activation request** (cooperative activation). Fall
   back to the AX frontmost attribute, then the private
   `_SLPSSetFrontProcessWithOptions` (isolated in `FrontProcess`; `status` reports
   `frontProcessFallback`). If all three fail, report `restored: false`.
9. **No previous app**, or it quit. Report `restored: false, reason: no_previous_app`.
10. **The guard's own revert** posts activation and Space notifications. A 1.5-second
    incident window folds them into the same event, so the guard never fights itself. The
    window ends as soon as the revert is verified: a target that activates itself again
    (a macOS 27 VM run: `NSWorkspace.openApplication`, reverted, then the private SkyLight
    call 0.6 s later) is a new incident and is reverted again, within the loop limit.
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
15. **An explicit activation must stick** (round 3: System Information, Notes and Preview were not
    in front after `macos_activate_app`; docs/features/tool-loop.md, section 12c). Once an
    activation is confirmed (the app stayed in front), that session's chosen app is allowed for
    10 minutes, not 3 seconds: its own activations (a launch finishing late, a window it opens) are
    recorded as `target_activated` by the agent and not reverted. The allowance ends when any
    other app comes to the front (with or without input: a keyboard switch or a slow Dock launch
    counts), when the session ends, when the agent activates another app, or when the guard
    stops. An unconfirmed activation grants only the usual 3 seconds (review of 56dc0c8). Pending `target_self_activated` events about that app from before the activation
    (a revert of its launch-time self-activation) are dropped from the activation's result, which
    otherwise read as the activation having failed (4fb31f99).
16. **A revert must give the keyboard back** (smoke-1 on 6f91869; tool-loop.md, section 12c).
    `activate` from the background worker could move NSWorkspace's frontmost app while the
    keyboard focus stayed with the other one. The revert's check (and its fallbacks to
    `AXFrontmost` and the window server) now requires NSWorkspace and the system-wide focused
    application to agree (`native/FrontApp.swift`). Allowances only ever extend: a lease's 10 s
    allowance is not cut to 3 s by an activation route inside it.

The causal window starts with the action and ends `agentCausalSeconds` after the
request that dispatched it returned. `macos_feedback` shows `inFlight` and
`agentCausal` per target.

## Verification

```sh
lockf -t 5400 -k ~/Library/Caches/macos-computer-use/e2e-suite.lock bun e2e/agent-desk.ts guard
```

Guard mode creates no virtual display and launches both fixtures with `open -g -n`.
It checks that:

- the guard is idle before any session, on for every observed target without opt-in,
  tracks the user's frontmost app as the app to restore, and is off after `turn_ended`;
- observing opens no causal window;
- a background AX press opens the window for its target only, and the window closes
  3 seconds later;
- the user's app stays in front, no event fires without an activation, and no test
  app took the user's focus.

With `MACOS_COMPUTER_USE_E2E_FOREGROUND=1` it also checks that:

- the fixture taking focus right after the agent pressed its "Activate Later" button
  is reverted;
- a self-activation with no agent action for more than 3 s is left alone and recorded
  as the user's;
- an activation requested through `macos_activate_app` is not reverted. The Space-switch path is not
automated yet; it needs a full-screen Space owned by a stand-in for the user's app.
