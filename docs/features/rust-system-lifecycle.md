# Rust system and lifecycle subset (RM-044B)

Status: integrated and VM-gated as a typed engine-socket subset. It does not claim full RM-044 or
production MCP-schema completion.

This slice adds typed `system_read` and `system_action` requests to the app-owned Rust engine
socket. It does not claim RM-044 completion or replace the existing Swift MCP tool routing.
The menu slice has separate ownership. System UI, menu extras, notifications, Dock, Spaces,
close, minimize, full screen, force quit and discard remain explicitly unsupported.
Opening a document and sending a reopen event to a running app are also unsupported. Extra
document-path fields are rejected by the wire schema; an exited app needs a fresh launch read.

## Wire contract

Strict-action failure inventory (before implementation): unit actions must reject `documentPath`
and fields belonging to another action; Raise/Move/Resize must reject extra fields while accepting
every required geometry field. A rejected frame must consume no authority or dispatch native work.
Adding `deny_unknown_fields` around a flattened internally tagged enum is not a valid fix: Serde
borrows that enum's fields, leaving valid keys for the outer unknown-field check to reject. Decode
through a strict tagged helper with ordinary struct variants, keeping the existing flat JSON and
serialization contract. VM evidence must include all six valid native action variants and rejected
per-variant extras; compilation alone cannot prove wire compatibility.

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

Action decoding uses a private strict tagged wire helper with explicit fields for each variant,
then converts to the engine's existing options/action types. Start/Activate/Quit each explicitly
accept only `observationId`; window variants accept exactly the fields shown above. Serialization
retains the original flattened shape. Unsupported extra fields produce `invalid_engine_frame`
before authority lookup or any native dispatch.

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
`start_app` compares the same four fields ([details](system-ui.md#starting-a-stopped-copy)).
Fresh identity prefers a live direct exact-PID result, otherwise one Workspace snapshot capped at
4,096 entries. After successful pre-consumption validation the request retains that native process
handle. Common/window rechecks, Activate/Quit dispatch and confirmation revalidate it without any
inventory lookup: exact PID, termination state, launch date, executable, bundle/name and policy.
A launch returns its observed native handle for final validation too. No name/bundle substitution
or action replay is allowed; consumed-authority final checkpoints remain in force.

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

Transient direct AppKit PID misses use the same exact-PID Workspace fallback across identity,
dispatch and launch checks; see the [VM lookup regression evidence](rust-system-native-lookup.md).

Review-fix failure inventory (before implementation): a target can hold an AX read beyond its
configured messaging timeout, preventing cancellation from returning and pinning the shared
mutation lock. A detached passive read must never consume authority or perform a late write;
repeated hangs must have a finite worker cap. Cancellation, deadline or operator/intervention
changes can also arrive during final bundle validation, after the earlier checkpoint but before
`open` is spawned. The actual launch boundary must check again and retain consumed-token unknown
semantics. Native geometry evidence must check both changed axes and both unchanged counterparts.
Failed setup, transport, assertions and cleanup must leave an unsuccessful artifact with errors.
Fixture activation alone cannot certify independent Workspace/AX keyboard-focus stability.
Final-dispatch review inventory: Activate/Quit's synchronous process lookup after the consumed
checkpoint can outlive cancellation, deadline or operator/intervention authority. Recheck the
consumed authority immediately before either native dispatch. Without a shipped observable
boundary inside that lookup, ordinary pre-dispatch cancellation can be tested but the exact
lookup/cancellation race must remain explicitly unproven; no product hook may manufacture it.

Before dispatch, each operation checks operator pause/stop, session, TTL, intervention state,
process identity, policy and display topology. TTL/session ownership is rechecked at the atomic
consume boundary. Window actions additionally re-read exact AX
identity, title, frame, capabilities and unique CG identity. These checks are repeated after
token consumption and before the native write. A post-consumption mismatch is conservatively
`system_action_outcome_unknown`, even when no write can be proven. Observe again; never replay.

Window lists cap at 64 entries. Passive window scans have a hard three-second waiting bound,
limited further by the request deadline, and cancellation is polled every ten milliseconds
while waiting. Synchronous AX IPC runs in a separate passive worker; a late reply cannot consume
authority, change focus or dispatch a mutation. At most four workers may remain in flight, including
detached reads; capacity exhaustion refuses instead of accumulating threads. Window-result handoff
transfers retained AX remote proxies exclusively to the waiting request after all worker reads
finish. Only that request may later write, after its own authority checks. Focus/main-window
confirmation reads use the same worker cap with a 150 ms wait bound. Messaging timeouts remain
advisory within the worker; the independent wait does not depend on macOS honoring them.
Window titles are capped at 240 Unicode scalars; oversized titles,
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
The launch helper checks control/operator/intervention again immediately before spawning `open`,
after the final filesystem/Workspace validation. Failure there retains unknown semantics because
the token has already been consumed, but does not spawn the launch helper.
Activate and Quit likewise recheck consumed authority after synchronous process revalidation,
immediately before `activateWithOptions` or `terminate`. A failure remains unknown and neither
native dispatch is sent. This is the same boundary contract as Start and window writes.
Telemetry records only fixed operation labels, window/display counts and confirmation counts;
it does not record titles, bundle paths or executable paths. Native text remains untrusted data.

## Verification and remaining parity

The [native lookup evidence](rust-system-native-lookup.md) records the failing VM artifact and
the single-action `private/native-lookup.json` receipt added to the existing activation scenario.

VM setup and teardown recover only exact kernel-identified fixture executables, including
unassigned PIDs and earlier interrupted runs. Failure inventory, identity bounds, the native
orphan probe and evidence requirements are in [lifecycle repeatability](rust-system-repeatability.md).

Integration failure cases, recorded before the combined fixture extension: a menu read must not
retire a session's separate lifecycle authority; an invoked menu command must run exactly once;
its changed window title must invalidate earlier window authority; a fresh lifecycle read must
restore the ability to raise that same window; and these background operations must preserve the
original foreground app. The fixture's menu counter and socket receipts make each claim repeatable.

`rust-system-lifecycle` drives the included AppKit fixture through the production engine socket.
It refuses to start unless both the VM environment marker and hypervisor sysctl confirm a VM.
Its 24 scenarios cover topology/unsupported output, redirected paths and changed launch metadata
(including executable mode changes), background-only bundles, refused document paths,
background launch and replay, already-running/reopen refusal, ambiguous twins, session
binding, exact move/resize readback, invalid/offscreen geometry, nonresizable windows, changed
titles, combined menu/window authority and one-shot native menu dispatch, activation policy and
native fixture activation, operator pause, external input, protected system
UI, rejected close/discard/force/reopen, foreground allowance cleanup, cancellation and timeout
after a real deferred quit, one-shot quit refusal, confirmed exit, fresh relaunch with stale
process authority, and telemetry privacy. Deferred-quit assertions wait for the fixture's native
quit counter before sending cancellation; neither path retries quit. The fixture-only native
deferral self-cancels on the next main-queue turn, with no fixed
sleep or dependency on the suspended command Timer. The pending quit identity and exactly-once
reply count are persisted. Repeated command-file `cancel-quit` is consumed without replying when
no deferral is pending, with before/after receipts in `private/deferred-quit-commands.json`.
The live app still keeps the engine's quit confirmation wait in flight for cancellation.
Its repeatable artifact
is `artifacts/rust-system-lifecycle-*/summary.json`, with private raw receipts under `private/`.
Cleanup checks the fixture executable/start identity, waits for its exit, stops the isolated
engine, and verifies that no members of its owned process group remain. Failed readiness and
cleanup paths stop/reap the owned host and preserve receipts when the socket was ready.

The passive-AX scenario adds three externally observed cases: cancellation of an app read,
cancellation of an action's passive preflight, and a preflight deadline. The native fixture's
real AX title callback writes an entry receipt, holds its reply for four seconds, and writes a
return receipt. The suite requires the waiting request to retire in under 700 ms, before that
return receipt, and independently acquires the per-UID mutation lock from another process.
After the target recovers, native geometry is unchanged and the unconsumed action authority can
still be used. `private/passive-ax.json` preserves replies, timestamps and callback receipts,
including failures. The cancelled preflight case regresses the former synchronous path, whose
one-second advisory read held the waiting request and action lock. Central VM execution is still
required to verify this runtime result; no source-only timing verdict is claimed.

`private/geometry.json` saves the native before/after rectangles. Move checks X and Y plus
unchanged width and height; resize checks width and height plus unchanged X and Y. Setup failures
after VM verification write a `phase:setup`, `ok:false` summary; RPC transport errors remain in the private receipts;
assertion and cleanup failures are both recorded in the terminal summary. A successful summary
requires all 24 scenarios. The activation case observes the native fixture's active flag only;
independent Workspace/AX settled-stability evidence remains unproven, even though the product
performs those checks. Cancellation during the final launch filesystem validation has no shipped
observable synchronization boundary and remains unproven by deterministic E2E. No product test
hook or alternate build was introduced for either gap.

The activation scenario also exercises ordinary pre-dispatch cancellation of Activate and Quit.
The test waits for server EOF on a shipped cancel frame before submitting the action with that
same request ID, then requires the cancelled outcome, unchanged native instance/quit/reopen counts,
geometry, active flag and foreground. A subsequent valid raise proves the cancelled action did
not consume authority. `private/predispatch-cancel.json` retains both cancelled replies and native
before/after state; normal RPC receipts retain the later authority use. These checks are folded
into the existing activation scenario and do not add a scenario count. They do not force or prove
cancellation inside the final synchronous Activate/Quit revalidation; that exact phase remains
unproven because no shipped observable boundary controls it. There are no product hooks.

The native lifecycle scenarios also require successful flat decoding of all six action variants.
Twelve extra-field cases cover `documentPath` on each variant plus window/geometry/force fields
that belong to a different or unsupported action. Native instance, window and quit/reopen state
must remain unchanged across rejected frames; the same authority must still raise the window.
`private/action-wire.json` preserves successful variant names and all rejected wire replies, even
on failure; the existing private receipts and native geometry evidence bind the successful calls
to the fixture. These additions pass in the canonical VM gate and add no scenario count.

Final-dispatch static handoff uses focused engine Clippy, Rust formatting, repository static
checks, changed-file Biome and staged-size/diff checks. Logs:
`/tmp/rm044-dispatch-fix61-{clippy,check,format,size}.log`. The central owner must rebuild the
candidate and run the lifecycle and shared action-lock/transport regression suites in the VM;
no full build, fixture, VM, host UI or browser was run in this lane.

Review-fix static validation uses focused engine Clippy with warnings denied, workspace and
fragment Rust formatting, repository TypeScript/static checks and changed-file Biome, Swift
fixture typechecking, staged-size and diff checks. Logs are under
`/tmp/rm044-system-fixes61-{clippy,check,swift,format}.log`. Full builds and all VM suites are
central gates; this lane launched no app, fixture or UI.

Run only through the shared VM lock after the orchestrator builds the candidate:

```sh
"$HOME/Library/Application Support/macos-computer-use/e2e-lock.sh" bun scripts/vm-e2e.ts run mcu-macos-27 rust-system-lifecycle
```

The canonical central run produces the required 24-scenario summary at
`mcu-macos-27b/out/2026-10-21T16-38-38-485Z`; repeat passes are retained at `16-15-47-895Z` and
`16-18-20-669Z`. Reproduce it with the command above, then run applicable regression/performance gates.
Native runtime proof,
MCP tool/schema integration, the broader Swift topology features, multi-display arrangements,
Spaces, app-name launch discovery and production cutover remain open. Exact PID-reuse and
concurrent-launch races, launch cancellation before the new PID becomes visible, helper failure
injection, save sheets, and app-controlled slow initialization still need dedicated VM evidence;
the suite does not claim to certify those cases. In particular, focus enrollment requires an
observed PID, so an app appearing only after a cancelled launch has returned is not covered by
that request's focus guard. No host UI was run.

The combined integration candidate and central gate prerequisites are recorded in
[RM-044 integrated subset](rust-rm044-integration.md). The separate
[menu slice](rust-app-menus.md) retains its own migration MCP surface and native fault suite.
