# Rust consolidation and development workflow

This is the implementation plan agreed on 2026-10-31. It extends the existing Rust
migration, rather than starting another rewrite or importing a second desktop engine.
The canonical task tracker remains `docs/RUST-MIGRATION-TASKS.md`.

## Working order

1. Improve preparation and evidence reuse so a coding session finishes host checks and
   packaging once, then runs its selected E2Es together later in the existing SSD VM.
2. Finish production native, JavaScript and browser integration in the existing Rust
   crates. Track implemented, verified, production-integrated and legacy-retired separately.
3. Finish the existing GPUI shell, setup and distribution work. Adopt agent-desktop's
   separate session/agent identity, explicit waiting feedback and portable action reports
   in those owners; do not build equivalent features in both runtime stacks.
4. Verify installation, direct MCP, Executor, cancellation and rollback against the exact
   candidate. Change production defaults only after that evidence exists.
5. Remove legacy runtime code, compatibility handlers and duplicate packaging only when
   each contract has a tested production owner. Preserve research and verification artifacts.

Keep the engine's observation authority, intervention checks, foreground policy, secure-field
behavior and uncertain-outcome/no-replay contract. Keep browser and JavaScript functionality
optional and lazy. A Rust-owned evaluator still supports agent-facing JavaScript; it must
not silently pretend to provide Node APIs, image output or bindings it has not implemented.

## Workflow findings

The current runner already uses one reusable VM per OS and executes selected suites in
sequence inside one guest session. It does not clone or reset a VM for every feature.
The benchmark families also share macOS 15; ordinary episode reset is process/settings
cleanup, while a full baseline restore reboots the same disk.

Historical 2026-10-23 session receipts show warm host preparation around 15–16 seconds,
one changed build at 135 seconds, and a full-run startup with about 28 seconds of boot
and 29 seconds of sync. These are historical observations, not new performance results.
Batching suites amortizes boot/readiness/sync; reusing verified preparation avoids rebuilding
an unchanged candidate. Neither optimization permits carrying dirty fixture state between
independent tests or skipping permission/readiness checks.

The workflow must support host-only preparation followed by a later selected or complete
guest run. A receipt binds source content, built outputs, dependencies and toolchain to the
checks that passed. Reuse is explicit and refuses drift; it never silently rebuilds or
certifies a new candidate. A host-prepared result is not a VM pass.

Benchmark preparation should be reused in the same way. Families run serially in one
canonical VM with one aggregate explicit cost cap. Keep task isolation and report preparation,
queue, tool, model, grading and teardown separately. No paid runs or performance lanes are
authorized without their existing explicit cap; this work changes the workflow, not that rule.

## Failure inventory before implementation

### Prepared-build reuse

- A failed, incomplete or unrelated preparation is accepted as a passing build.
- Changed tracked or untracked source, dependency bytes, output bytes, executable modes,
  symlink targets or toolchain are hidden by unchanged timestamps or a clean Git status.
- A receipt from another checkout is reused, or a malformed/oversized receipt is accepted.
- A cancelled preparation publishes a ready receipt; a later change invalidates coverage
  without being reported; missing logs are mistaken for verification evidence.
- Validation starts a VM, installs an app or dispatches an action before rejecting drift.
- Explicit suite selection loses dependencies or is reported as complete coverage.
- Reusing build checks reuses a previous VM verdict or bypasses fresh guest readiness.
- Interrupted runs leave a running guest or fail to retain their original preparation link.

### Benchmark batching

- A cap is applied separately to each family, multiplying approved spending.
- A family failure or unreadable spend report is treated as zero cost and the next starts.
- Repeated family flags are silently ignored; an invalid family boots the VM first.
- A full sync/reset is repeated unnecessarily for every family, or removing it permits
  task contamination, missing apps, changed permissions or a stale installed product.
- Baseline and candidate differ in tasks, model, input state or source identity, invalidating
  a claimed performance comparison. Recovery replays an uncertain action.

### JavaScript/native integration

- A JavaScript binding bypasses engine ownership, policy, cancellation or deadlines.
- A cancelled/reset cell continues native work or acquires authority for a subsequent cell.
- A returned native result exceeds the bridge bound, exposes unsupported behavior as success,
  or disagrees with the direct engine API.
- Engine errors lose their code or delivery semantics and invite unsafe replay.
- JavaScript or a binding is treated as a sandbox, or silently falls back to TypeScript.
- Completed read-only bindings are described as full native/browser or production parity.

### Native app bindings, images and bounded input waiting (next coding batch)

- A cached app object guesses a changed element, silently observes/retries after uncertain
  delivery, retains consumed authority after failure, or accepts a ref from another snapshot.
- Cell cancellation/reset masks whether a mutation was dispatched; a caught JavaScript error
  loses its native outcome or encourages replay. Successful earlier actions disappear when a
  later statement fails. A late callback emits images or acts after its cell ends.
- An app wrapper invents support for coordinate clicks, automatic app launch, menus, browser
  bindings or rich paste that its Rust implementation does not yet provide.
- Screenshot output bypasses the engine's capture policy, reports geometry inconsistent with
  its bytes, is mislabelled as paired/atomic AX+capture evidence, or authorizes pixel input.
- Image bytes go through the 1 MiB JSON binding channel, leak into text/logs, exceed a bounded
  per-cell budget, contain invalid PNG data/dimensions, or trigger unbounded decompression.
- Typed-array subviews emit their entire backing buffer, detached buffers are accepted, or
  option getters/prototype changes bypass input validation. Images outlive their owning cell.
- Input waiting changes the existing immediate-refusal contract by default, waits without a
  finite ceiling, ignores cancellation, renews its deadline across IPC, or consumes observation
  authority before it holds the lock. The target changes while queued and is not revalidated.
- Queuing blocks read-only requests, changes atomic-batch interleaving, bypasses Pause/Stop or
  intervention checks, leaks a lock after error, or is incorrectly described as FIFO fairness.
- Queue metrics record user content instead of bounded timing/count metadata.

Implement app bindings and image output in the current Rust migration server, sharing the
native engine boundary. Keep unsupported operations explicit and production defaults unchanged.
Input waiting is opt-in, capped by the request deadline and a short independent ceiling;
existing callers retain immediate refusal. Extend actual fixture/MCP E2Es before VM acceptance.
The user again requested coding first and deferred guest execution on 2026-10-31.

### Rust gateway session backend

- Selecting Rust still requires or launches Node/server.js, or falls back silently after a
  missing Rust binary/socket. A migration catalog is advertised as production parity.
- The gateway reuses a daemon from another backend/build/socket configuration and sends a
  call to the wrong runtime. A mismatch starts a competing daemon or kills existing sessions.
- Gateway session IDs and engine ownership diverge; one session's disconnect/reset releases
  another's resources. A catalog probe is confused with a durable session.
- Switching the candidate path changes the default installed backend before its guest gate.
- Cancellation, progress, image results or unknown-outcome handling change across the new hop.

Add an explicit Rust backend to the existing gateway, with runtime-identity checks and the
same session ID passed to the child/engine. Keep the legacy backend as the current default.
Prove the candidate through real gateway/MCP processes in the existing native-app VM suite,
including a deliberately nonexistent Node path and backend-mismatch refusal.

### Browser APIs, native compatibility and operator UI (next coding batch)

- Enabling page operations bypasses the app-owned Pause/Stop, blocked-app/category or blocked-site
  decisions; a missing/unreadable policy source silently means allow. Queued commands survive Stop.
- An older extension cannot enforce the new policy but is treated as compatible; wrappers or
  nested CDP sessions widen the task/tab scope; policy changes fail to reach dispatch.
- Browser/tab handles leak credentials, cross session ownership, silently reconnect after uncertain
  dispatch, or keep operating after reset/disconnect. Tab creation/close is replayed on timeout.
- A ref survives navigation, DOM replacement or a different tab; ambiguous targets are clicked;
  password values enter snapshots or input actions. Screenshot bytes/geometry are inconsistent,
  secure regions remain visible, or screenshots are described as atomic page observations.
- Page JavaScript errors/remote failures are mistaken for successful input. Browser results,
  events, images, trees, retained handles and output have no bounds.
- Native compatibility wrappers bypass existing window/menu/input authority, silently ignore
  unsupported options, or fabricate success for APIs that remain unimplemented.
- The UI changes engine state only visually; Pause/Resume/Stop lack actual readback. Permission
  setup infers a grant from opening Settings, prompts on startup, or changes host permissions
  during build/checks. A stalled read blocks the UI executor or stale refresh overwrites newer state.
- Settings/onboarding controls hide unavailable capabilities, create duplicate runtimes, or
  conflate a compile pass with native GUI acceptance. UI additions violate the existing design.

Continue on the existing branch, implement into the owning crates/extension, and preserve all
unrelated work. Browser content stays behind explicit migration configuration until its policy
and native-extension E2Es pass. Native compatibility shares existing engine dispatch. The Rust
UI uses the existing design direction and app-owned state; VM visual/interaction verification
remains deferred as requested, while host formatting, lint, type and build checks remain required.

## Evidence and acceptance

Write failure scenarios before code and extend the existing VM E2Es, not unit-test suites.
The user requested coding and host checks now, with SSD VM verification later. Until the
relevant guest runs pass, changes remain explicitly unverified at runtime and production
defaults remain unchanged. Each run retains source/build receipts, exact coverage, logs,
machine-readable assertions and visual artifacts where behavior is visible.

Hardware-dependent multi-display/rotation acceptance remains blocked until a suitable test
environment is available. That must not block independent integration work or be marked passed.
Preserve one VM per OS, run only one at a time, never run fixtures/UI tests on the host, and
leave guests stopped. Use the existing compiler queue/cache and VM workflow.

### Compatibility, settings, cursors and activity continuation (2026-10-31)

Failure scenarios before implementation:
- Locator resolution silently picks among multiple matches, ignores unsupported options,
  retries a dispatched mutation, or outlives its tab/session/document authority.
- Download collection fetches a resource twice, changes browser-wide download policy, leaks
  an interception lease, publishes a partial file, or crosses task ownership after cancellation.
- Native drag/wait/window wrappers bypass the existing observation and input controls, or
  image convenience helpers imply atomicity or authorize unobserved coordinate input.
- Settings overwrite unknown preferences, touch the real domain from a VM test, display a
  successful save before readback, or expose a write operation through the agent protocol.
- Activity records contain input text, window titles, URLs, screenshot pixels or full paths;
  queues/history/disk use grow without bounds, or writing history delays dispatch.
- Cursor presentation steals focus, intercepts clicks, shows over another application's
  window, survives Stop/disconnect/turn-end, or assigns one agent another agent's target.
- A timeline clear races a queued write and resurrects cleared entries; exports omit their
  build/schema identity, report uncertain input as confirmed, or overwrite an existing file.
- UI work runs while closed/idle, animation ignores Reduce Motion, errors are hidden, or
  compile success is confused with VM/native interaction acceptance.

Use existing ownership and extension implementations. Add bounded engine presentation events
and an app-owned journal consumer; agents receive read-only metadata, settings remain operator
controls. Finish static/build checks now and retain VM scenarios for the deferred acceptance run.

### First VM gate corrections (2026-10-31)

The immutable 22-suite run at `18-22-53-102Z` passed 14 suites and failed 8. The browser
capture and Timeline cases reproduced in the two-suite `18-30-38-073Z` run. Preserve both
verified artifact sets and the pre-run source checkpoint.

Failure constraints for the corrections: reject a noncanonical benchmark VM before other
benchmark parsing; execute TypeScript checks with the Bun binary actually present in the guest;
create the benchmark report directory even on failures; flush pending trace bytes on the writer
thread within a bounded interval with no idle polling; a fresh request after active cancellation
must receive the new generation, while previously queued work stays invalidated and cancelling
queued work must not reset an unrelated active cell. Browser capture must retain its before/after
privacy guard and identify which geometry property changed. Native menu automation must wait for
observable UI changes and preserve failed pixels/readback, rather than assuming AXPress means a
frame has been presented. No mutation is retried to make a test pass.

The browser VM fixture also exposed a wrapped inline link whose bounding-box centre lies in
empty space. Ref actions must hit-test real visible client rectangles, while a fully occluded
control must remain refused with its fixture action counter unchanged. The download boundary
also requires transport space for base64 expansion of the advertised 16 MiB payload; verify
actual endpoint bytes and exactly one fetch at that size.
