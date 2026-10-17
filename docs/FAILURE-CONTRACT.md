# Failure contract, defined before implementation

- Missing Accessibility permission: refuse observation and input with actionable settings guidance.
- Missing Screen Recording permission: refuse screenshots; do not return a blank image as success.
- Missing/terminated app: fail for the exact process; never select a similarly named app.
- Old, foreign, or consumed observation: refuse the action and require a fresh observation.
- Changed UI element: refuse rather than reuse an index against another element.
- Secure text: redact values and refuse text/value manipulation of secure fields.
- App not frontmost: deliver only through the selected background route. Explicit foreground delivery runs as a foreground lease (raise for the action, restore the user's app) only when the user's foreground policy allows it, and is refused under `never` ([tool loop](features/tool-loop.md), section 6). Never silently raise another app.
- Coordinates outside the observed app windows: refuse before emitting input.
- Concurrent actions: serialize per MCP server and use a host process lock during native actions.
- Worker crash/timeout: report an unknown outcome for mutations, close the affected connection, release held input, and never replay. A stuck JavaScript process is terminated.
- Queued work belongs to the runtime/connection that accepted it. Reset, timeout or close discards that generation's queued calls before dispatch, including calls queued during worker startup. A cancelled MCP JavaScript request cannot start later. New requests may establish a new runtime/connection.
- Gateway deadlines include native wait timeouts, held-input duration/count and foreground-lease waits. A valid long native operation must not be cut off by the gateway's former fixed deadline.
- Keyboard entry and held keys refuse a focused secure field, using the same focus resolution as text entry, before sending input. Native E2E checks the field's own length in both foreground and background delivery.
- Synthetic scrolling reaches the target in the requested direction, whether or not the session inverts posted wheel events for natural scrolling (measured per session, not assumed from the preference or the app type). A scroll that moved away from the requested end is reported as `direction: "opposite"` and repaired through the scroll bar where possible, never as moved. Verify down/up/right/left from mid-document against actual AppKit and Chromium scroll offsets and the sign of the wheel deltas each target received, with the pointer and foreground unchanged during each action.
- Successful native dispatch: report dispatched, not that the user's intended result was achieved.
  The result's `effect` and `expectation` are bounded observations after a settle, not proof
  of intent ([batch, effects and expectations](features/batch.md)).
- After every mutation: the observation it used is consumed. A successful single action returns the next observation, whose carried elements are re-checked with fresh reads (frame included) when used and whose coordinates are limited to windows that did not move; after an error or an uncertain outcome there is none and the caller must observe ([tool loop](features/tool-loop.md), section 1).
- AX traversal stalls/large trees: bound depth, node count, and AX call time; report truncation.
- App screenshots may contain user data: capture only the exact requested app window. A display
  capture draws only windows of apps the session may use; secure fields are filled in every
  image before it leaves the worker, never-capture apps are refused, and a partial field scan
  is reported as such ([capture privacy](features/capture-privacy.md)).
- Progress notifications are bounded per call (rate, count, budget) and never carry app text;
  large text results are linked, never truncated without a way to read the rest
  ([protocol](features/protocol.md)).
- MCP shutdown: dispose the owned session and close its connection; do not terminate a shared native daemon or other agents' processes.
- Activity timeline: record metadata only (never typed text, values, key names, clipboard contents, error messages or screenshots unless the user turned thumbnails on); a store failure never fails or delays the action; agents read only their own session's entries and cannot clear or export history (docs/features/activity.md).
- Structured actions (shortcuts, AppleScript/JXA, App Intents discovery): runs are bounded in time and output and cancellable; scripts run in a helper without the worker's privacy grants, reach only the app they name and never raise an Automation prompt unasked; timeouts and cancellations after anything reached the target report an unknown outcome and are never replayed (docs/features/structured-actions.md).
- Set-of-marks, AX quality and distractions: marks need Screen Recording and the validated paired read; mark ids are bound to that observation (fresh, single use, unchanged window); detection is on-device Vision only; distractions are notes that never block input (docs/features/marks.md).
- Native E2E permission refusal: save a blocked result, never label it a passing UI test.
- Compiled workflows and teach mode: replay resolves every target freshly, never chooses between ambiguous matches, never repeats a step whose outcome is uncertain, and stops with a hand-off report; secure-field input is never stored. Full lists: [workflows](features/workflows.md), [teach](features/teach.md).
- VM E2E failure: a failing, missing, duplicate, out-of-order or malformed selected-suite result produces a failed summary and nonzero runner exit. HTTP/upgrade authentication failures must leave the browser host alive for the next valid request.

## Native intervention cases (planned before implementation)

The initial plan and failure inventory are retained in
`artifacts/parity-gaps-20261016/PLAN.md`.

- External target input must stop an in-flight primitive and release held input.
- Own synthetic events and other apps' events must not interrupt the target.
- Each owner needs an explicit state read after 750 ms without target input; elapsed
  time, an early read, an automatic action refresh, or another owner's read cannot
  authorize its old observation.
- Input during observation invalidates that read; monitor replacement/PID reuse
  invalidates every old token. An unavailable monitor blocks further input and
  reports that an in-flight mutation may already have partially completed.
- Event callbacks pass the original event through unchanged and retain no key text.
- Stop, turn end and client disposal release owned taps and stale observations;
  ending one owner must preserve another owner's monitor.
- OS-delivered external-process tests are labelled separately from physical
  keyboard/mouse evidence. No private test callback may stand in for delivered input.

## Paired state and image cases (planned before implementation)

- Pin the exact app/window and compare the tree, selected ranges, window geometry,
  input generation and supported AX change notifications around a fresh capture.
- Reject changed, truncated, failed or timed-out reads. Discard their snapshots;
  do not emit a partial text/image pair or reuse the prior image's coordinates.
- AppKit builds some accessibility subtrees lazily on the first read and posts no
  notification (macOS 26+: the full-screen button's tiling group), so a first paired
  read can see the tree grow. When only elements differ (no input, no notification,
  same app and windows), read the whole pair once more; that attempt passes every
  check, nothing from the first is returned, and `captureAttempts` reports it. A
  rejection names the check that tripped and the changed parts (keys and roles only).
- Return the captured window's pixel dimensions and point bounds together, so
  resizing cannot silently change the coordinate conversion.
- Prove the image and AX text agree with native OCR, plus real changing UI,
  multiple windows, resize/recovery, and a coordinate click after resize.
- Retain secure-value redaction. Missing Screen Recording may produce explicit
  text-only output; it must not be labelled a successful paired capture.
- Do not claim OS atomicity: app content not exposed to AX and unreported
  between-read changes cannot be ruled out by a public snapshot API.

E2E scenarios: MCP initialize/discover; permissions; running-app inventory; fixture
observation; AX button click and readback; stale-reference refusal; text replacement
and readback; keyboard insertion and readback; invalid app/target refusal; native
screenshot when permission exists; clean client/server/worker shutdown.

## Paste lifecycle cases (planned before implementation)

- Snapshot every clipboard item/type before replacement; refuse unreadable or
  oversized originals and a concurrent clipboard change without clearing them.
- Keep originals only in a separate clipboard owner's memory. Parent disconnect,
  crash and deadline must restore them only while that owner still owns the board.
- Serve promised formats lazily and acknowledge actual data requests. A clipboard
  watcher reading data is insufficient: require the same focused editor to change.
- Wait for a bounded quiet interval in supported AX notifications and editor state;
  check cancellation, Stop, intervention and foreground throughout the wait.
- Restore on success/error, preserve a concurrent user replacement, and report
  uncertain delivery or cleanup without replay. Never log clipboard contents.
- Exercise real AppKit paste with formatting, delayed handling, no handling,
  asynchronous UI changes, concurrent replacement, disconnect and worker crash.

## Browser transfer cases (planned before implementation)

- Test browsers must use a fresh project-local profile, `--use-mock-keychain` and
  `--password-store=basic`, with managed Playwright startup and bounded cleanup.
  Never grant a Keychain prompt or use an existing user's browser profile.
- Exercise the real intercepted file chooser, multiple files, escaped/Unicode
  names, clearing selection, navigation/stale handles, and actual multipart bytes.
- Download original tab responses, including authenticated POST and redirects;
  never re-fetch a mutation or change browser-wide download behavior. Cover Blob
  links and `download` attributes as well as Content-Disposition attachments.
- Give each tab one exclusive download lease; scope data/events to its exact
  owner. Concurrent tabs, including identical URLs, must remain independent.
- Bound bytes, time and chunk messages. Reject partial/failed/oversized bodies;
  publish only a complete file via atomic rename, with safe filenames and hashes.
- A timeout, Stop, reset, disconnect, closed tab or exception must release owned
  interception/streams and settle waiters. No automatic replay or leftover pause.
- Do not disrupt a pre-existing Playwright request route: refuse conflicting
  interception explicitly. The download collector uses public debugger domains
  and existing extension permissions, not Chrome's global Downloads configuration.
- Large Playwright upload payloads must cross Chrome's 1 MiB native-message limit
  in ordered, bounded chunks. Reject missing, duplicate, mismatched or expired
  assemblies before dispatch; a completed assembly can dispatch only once. Drop
  partial assemblies on disconnect/Stop. Preserve CDP session IDs on errors so a
  rejected payload cannot crash the client or be mistaken for another request.
- Preserve explicit `null` results across the evaluator/service bridge in both
  directions, including browser callbacks and `Download.failure()`.

## Parity closure regression cases (before implementation)

- A synchronous throw, rejected top-level await, syntax error, or native error must
  return the original error promptly through MCP, not wait for the tool timeout.
- Errors must complete once, preserve already emitted output and allow another
  cell to run without replaying an input action.
- A truly nonterminating cell must still be killed/reset with an uncertain-outcome
  warning. A late error from an old cell must not settle a newer cell.
- Image bytes created inside the JS context must emit correctly across realms;
  PNG dimensions and content are verified against native and browser fixtures.
- An installed worker must have the same designated requirement across rebuilds;
  never silently replace a certificate-signed installation with an ad-hoc build.
- Chrome setup must distinguish extension installation, native-host registration,
  a current live connection, and a stale registry file.
- A drag completion does not imply permission granted. Setup must remain usable
  when Settings fails to open, the user skips, or a required restart is pending.
- Simultaneous GUI and MCP startup must converge on one worker. A losing process
  must never unlink the socket of a running worker. Only the process holding the
  daemon lock may remove an owned, verified-stale socket.

## E2E socket directories (planned before implementation)

- A Unix socket path longer than 103 bytes (104 with its NUL) cannot be bound; a suite whose
  socket lives under the checkout's `build/` fails to start its worker in a worktree. Every
  suite gets its sockets from one helper (`e2e/socket-dir.ts`), which refuses a path that does
  not fit before anything is launched.
- The directory is private and per run: created with `mkdtemp` (mode 0700, owned by the
  user) under `$TMPDIR`, or under `/tmp` when `$TMPDIR` is too deep. Never the user's
  `~/Library/Caches/macos-computer-use`, where the shared `control.sock` lives; two suites
  never share a socket or its lock file.
- The gateway directory is a not-yet-existing child of such a directory, so the gateway
  creates it with its own private-mode check.
- The directory is removed when the suite exits. Suites still ask their worker to
  `shutdown_if_idle` first; a worker still deferring its exit keeps its open socket.
- No per-suite length checks or fallbacks remain.

## Test workers and suite cleanup (found on the integration tree, 2026-10-17)

- A test process (MACOS_COMPUTER_USE_E2E_TEST_GRANTS, set by e2e/test-worker.ts) that has no
  private socket must fail (`test_socket_required`) instead of connecting to or launching a worker
  on the user's control.sock. Found: e2e/gateway.ts without `--native` passed the test flags but no
  socket, so `turn_ended` started a test worker on the user's socket. A worker started with
  `--e2e-test-grants` on control.sock exits at once (64).
- Servers a suite starts get the private socket explicitly: StdioClientTransport without `env`
  passes only the SDK's default variables, so such a server would use the user's worker.
- A test worker never takes the foreground: it ignores reopen events, shows its setup window
  without activating, and if anything activates it anyway the previous app gets the foreground
  back at once; `macos_feedback.testWorker` counts such incidents.
- Every exit path of a suite ends what it started: workers serving a socket of the run's private
  directory (e2e/socket-dir.ts) and fixtures running from the checkout's build folder
  (`stageTestWorker` registers it), besides each suite's own shutdown and quit steps.
