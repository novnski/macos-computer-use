# Benchmark run, 2026-10-17

Main `db239d0` benched on public computer-use suites from a MacArena UTM guest (macOS 15.6.1,
Apple Virtualization, 8 GB) on an Apple M3 Max host (macOS 27.0.1). The model is Claude Sonnet 5.5
through `eval/runner.ts`, with prompt caching and the server's default (core) tool profile.

## Bugs found while running it

Each entry says where it was seen, what happened and its status. Product bugs come first.

### Product

1. **A Screen Recording grant is not picked up until the worker restarts.** In the guest the
   switch was turned on while the worker was running. macOS showed "may not be able to record
   the contents of your screen until it is quit", the setup window stayed on "Waiting for the
   Screen Recording switch…", and `macos_permissions` kept reporting `screenRecording: false`
   until the worker process was restarted over SSH. Expected: setup notices the switch and
   relaunches the worker itself (or "Quit & Reopen" brings it back in the same mode).
   Status: open.
2. **"Turn On…" for Screen Recording does not add the worker to the list.** On macOS 15.6.1 the
   Screen & System Audio Recording list stayed empty ("No Items") after the setup button opened
   it, so the worker had to be dragged in from the helper panel. Accessibility's "Turn On…" did
   list the worker. Expected: the request registers the worker so only the switch is needed.
   Status: open.

3. **Stale observation ids cost the most steps.** In the 3-task pilot, 7 of 50 tool calls failed
   with `stale_observation`: the model clicked with the observation id it used one action
   earlier, and an action consumes its observation. Each one costs a step (of 15) plus a fresh
   `macos_observe`. A successful click answers with an effect summary ("AXButton \"Don't
   Check\" disappeared; a window closed") and `requiresObservation: true` but no new id, so the
   model reuses the old one. Expected: an action's result carries a fresh observation id with
   the changed elements (which still satisfies "observe before deciding"), or the old id stays
   valid while the window is unchanged. Status: open.
4. **App names that `macos_start_app` accepts fail elsewhere.** `macos_start_app {"app": "Visual
   Studio Code"}` succeeded, then `cua.getApp("Visual Studio Code")` returned `app_not_running`
   (the process is named "Code"); `macos_observe` worked only with the bundle id. Expected: every
   tool resolves the names `macos_start_app` resolves. Status: open.
5. **A failed `js` cell carries the whole API guide.** An `app_not_running` error inside a cell
   came back with the 11.8 KB `cua` documentation (about 3,000 tokens) between the flag and the
   one-line error. Expected: the error alone, or a short pointer to the guide. Status: open.
6. **Keyboard shortcuts in a background app fail with `foreground_required` even when the
   foreground policy is `always`.** The model had to retry through `js` with `app.activate()`.
   Expected: with the policy at `always`, the route brings the app forward itself, or the error
   says which `delivery` value to pass. Status: open.

### Eval runner (`eval/`)

3. **Readiness checks called a tool the default profile hides.** `prepare-base` and every episode
   called `macos_permissions`, which the core tool profile no longer publishes ("Tool
   macos_permissions not found"). Fixed in `0263a40`: those checks use a separate full-profile
   connection, and the model keeps the default profile.
4. **The SIP message asked for an impossible rerun.** It said to rerun `prepare-base
   --wait-for-grant`, but `prepare-base` refuses while the base exists. The message now says to
   delete the base first (`0263a40`). Still open: a rerun clones again, so a grant made after the
   20-minute wait expires is lost with the old base.
5. **The IP fallback cannot read UTM's files.** When `utmctl ip-address` returns nothing, the
   runner reads the clone's MAC address from UTM's container, which macOS refuses ("you don't
   have permission to view it"). It works only while `utmctl ip-address` answers. Status: open.
6. **The download instructions write into UTM's container.** macOS refuses writes into another
   app's container ("Operation not permitted"), so the image was downloaded to
   `~/Library/Application Support/macos-computer-use/eval/staging/` and opened in place with
   `open -a UTM`. Status: open (docs/features/evaluation.md).
7. **Preflight misses a VPN that blocks VM networking.** With NordLayer connected (default route
   through `utun6`), guests got no DHCP lease and self-assigned 169.254 addresses; preflight
   still said GO. Status: open (preflight should warn when the default route is a VPN tunnel).

8. **The macOSWorld port ran on the wrong image.** `--suite macosworld-port` clones the one
   prepared base (MacArena.utm), but MacArena's bucket README says OSWorld and macOSWorld tasks
   use `osworld.utm` (`--vm_name osworld`). Status: open; each suite needs its own base.

### Environment notes (not bugs in this repo)

- The MacArena image runs with SIP on and grants nothing to SSH sessions, so the worker's
  Accessibility and Screen Recording need one admin authentication in the guest. That was the
  only manual step; every episode clones the granted base.
