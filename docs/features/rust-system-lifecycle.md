# Rust system and lifecycle subset (RM-044B)

This slice adds typed `system_read` and `system_action` requests to the app-owned Rust engine
socket. It does not claim RM-044 completion or replace the existing Swift MCP tool routing.
The menu slice has separate ownership. System UI, menu extras, notifications, Dock, Spaces,
close, minimize, full screen, force quit and discard remain explicitly unsupported.
Opening a document and sending a reopen event to a running app are also unsupported. Extra
document-path fields are rejected by the wire schema; an exited app needs a fresh launch read.

## Wire contract

`system_read` accepts one of these shapes (inside the normal engine `call` envelope):

```json
{"method":"system_read","kind":"app","target":{"kind":"pid","pid":123}}
{"method":"system_read","kind":"launch","bundlePath":"/absolute/path/Example.app"}
{"method":"system_read","kind":"topology"}
```

App reads return standard AX windows with stable AX IDs, unique matched CoreGraphics window
numbers, geometry and capabilities. Display reads use only the public active-display API.
Topology reads grant no mutation authority and expose no foreign window titles. Launch plans
require an explicit canonical `.app` path, an APPL bundle, a regular executable and bounded
Info.plist. Redirected bundle paths and executable symlinks are refused. Starting an already
running bundle is refused; observe its exact PID instead.

A complete, quiet app or launch read issues a session-bound UUID valid for 60 seconds. A new
complete read of the same process/bundle in the same session replaces its earlier authority;
another session's read does not revoke it. Each dispatched action
consumes authority atomically and returns `requiresObservation:true`; successful actions never
issue another authority. Other sessions cannot consume it.

```json
{"method":"system_action","observationId":"...","action":"start"}
{"method":"system_action","observationId":"...","action":"activate"}
{"method":"system_action","observationId":"...","action":"quit"}
{"method":"system_action","observationId":"...","action":"raise","windowId":"..."}
{"method":"system_action","observationId":"...","action":"move","windowId":"...","x":80,"y":90}
{"method":"system_action","observationId":"...","action":"resize","windowId":"...","width":500,"height":350}
```

`start` uses background LaunchServices (`/usr/bin/open -g -n -a`) once, waits at most five seconds
for the exact executable and finished launch, and enrolls the new PID in the existing focus
guard using the pre-launch foreground. The guard stays in flight for the remaining launch wait.
The `-n` flag prevents a race from reopening an already-running application. Multiple matching
instances are an unknown outcome, and the first observed process's PID/start identity is pinned:
an exited or replaced instance is never adopted as a successful launch. Its launch date must be
at or after dispatch. This is public Workspace evidence, not a process handle returned by
LaunchServices; a concurrent same-bundle launch cannot be attributed conclusively. Every return
path reaps the exact owned `open` child; it never kills or relaunches the application to roll back
an uncertain launch. Launch authority binds canonical bundle/executable
paths and device/inode/size/modification/change/permission/ownership metadata for bundle,
Info.plist and executable; it is
not a cryptographic code-signature attestation. The live app identity additionally binds PID,
bundle, executable and public `NSRunningApplication.launchDate` across every mutation.

`activate` is an explicit foreground operation, authorized through the existing foreground
policy. It dispatches one public activation call, then requires Workspace and system-wide AX
keyboard focus to agree for 150 ms, within two seconds. A confirmed activation is recorded as
explicit in the focus guard. The temporary foreground allowance starts only after atomic
authority consumption and is revoked when the action finishes, including on failure; it does not
authorize a later background action to take focus. Preflight refusals enroll no focus target.
`quit` calls public `terminate` once and observes exit for up to
two seconds. An app that declines quit or opens a save dialog returns `confirmed:false`; there
is no fallback close, force-quit, save choice or discard action. A confirmed exit returns
`app:null`; post-action reads never substitute a new process that reused the old PID.

## Failure contracts

Before dispatch, each operation checks operator pause/stop, session, TTL, intervention state,
process identity, policy and display topology. TTL/session ownership is rechecked at the atomic
consume boundary. Window actions additionally re-read exact AX
identity, title, frame, capabilities and unique CG identity. These checks are repeated after
token consumption and before the native write. A post-consumption mismatch is conservatively
`system_action_outcome_unknown`, even when no write can be proven. Observe again; never replay.

Window lists cap at 64 entries; per-read strict budgets and a three-second overall AX budget
bound unresponsive targets. Window titles are capped at 240 Unicode scalars; oversized titles,
ambiguous frames, modal/minimized/nonstandard windows and incomplete structural reads cannot
authorize window mutations. No private window-number API or nearest-frame fallback is used.
Geometry must be finite, positive, bounded and fully inside one active display with a 24-point
top guard. This is a display-bounds check, not a complete Dock/notch/visible-work-area model.
Move and resize write only their own AX attribute and confirm actual resulting geometry;
raise confirms the main window. Apps may constrain geometry, so unconfirmed success is
diagnostic and cannot authorize another operation.

Protected apps, blocked apps/categories and system surfaces are refused before AX content is
read. Launch plans also check configured path/category blocks, protected executable names, and
the `LSUIElement`/`LSBackgroundOnly` bundle flags before launch.
External input invalidates authority through the existing intervention monitor. Cancellation,
operator changes, timeout, read failure or target change after consumption produce an unknown
outcome with explicit observe-before-replay wording. AX action timeouts are capped by the
remaining request budget. No automatic retry dispatches a mutation.
Telemetry records only fixed operation labels, window/display counts and confirmation counts;
it does not record titles, bundle paths or executable paths. Native text remains untrusted data.

## Verification and remaining parity

Integration failure cases, recorded before the combined fixture extension: a menu read must not
retire a session's separate lifecycle authority; an invoked menu command must run exactly once;
its changed window title must invalidate earlier window authority; a fresh lifecycle read must
restore the ability to raise that same window; and these background operations must preserve the
original foreground app. The fixture's menu counter and socket receipts make each claim repeatable.

`rust-system-lifecycle` drives the included AppKit fixture through the production engine socket.
It refuses to start unless both the VM environment marker and hypervisor sysctl confirm a VM.
Its 22 scenarios cover topology/unsupported output, redirected paths and changed launch metadata
(including executable mode changes), background-only bundles, refused document paths,
background launch and replay, already-running/reopen refusal, ambiguous twins, session
binding, exact move/resize readback, invalid/offscreen geometry, nonresizable windows, changed
titles, combined menu/window authority and one-shot native menu dispatch, activation policy and
keyboard focus, operator pause, external input, protected system
UI, rejected close/discard/force/reopen, foreground allowance cleanup, cancellation and timeout
after a real deferred quit, one-shot quit refusal, confirmed exit, fresh relaunch with stale
process authority, and telemetry privacy. Deferred-quit assertions wait for the fixture's native
quit counter before sending cancellation; neither path retries quit. Its repeatable artifact
is `artifacts/rust-system-lifecycle-*/summary.json`, with private raw receipts under `private/`.
Cleanup checks the fixture executable/start identity, waits for its exit, stops the isolated
engine, and verifies that no members of its owned process group remain. Failed readiness and
cleanup paths stop/reap the owned host and preserve receipts when the socket was ready.

Run only through the shared VM lock after the orchestrator builds the candidate:

```sh
"$HOME/Library/Application Support/macos-computer-use/e2e-lock.sh" bun scripts/vm-e2e.ts run mcu-macos-27 rust-system-lifecycle
```

This branch was checked statically; the suite has not been executed here. The central run must
produce the 22-scenario VM summary, then run the applicable regression/performance gates.
Native runtime proof,
MCP tool/schema integration, the broader Swift topology features, multi-display arrangements,
Spaces, app-name launch discovery and production cutover remain open. Exact PID-reuse and
concurrent-launch races, launch cancellation before the new PID becomes visible, helper failure
injection, save sheets, and app-controlled slow initialization still need dedicated VM evidence;
the suite does not claim to certify those cases. In particular, focus enrollment requires an
observed PID, so an app appearing only after a cancelled launch has returned is not covered by
that request's focus guard. No host UI was run.

The combined integration candidate and central gate prerequisites are recorded in
[RM-044 integration preparation](rust-rm044-integration.md). The separate
[menu slice](rust-app-menus.md) retains its own migration MCP surface and native fault suite.
