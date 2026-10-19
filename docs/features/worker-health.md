# Worker health: an app that stops answering, a worker that stops answering

MacArena round 4, episode efddc032 (index 116 of 138, main 1e27fb3): `macos_observe` of System
Settings (Users & Groups) ran into `worker_timeout` after 60 s, and so did four more observes and
a `js` `getApp`. Window screenshots of the same app answered in 0.3 s, so the time went to
Accessibility, not ScreenCaptureKit. The server dropped its connection, but the shared worker
daemon kept holding `action.lock` for more than 30 minutes: every action in that episode and in
the next 18 episodes (new sessions, new servers) got `action_busy` until the process was killed
by hand. Their observes kept answering, so the main thread was alive; the lock was held by a
request that never returned.

## Failure modes, written before implementation

### An app that stops answering Accessibility

1. **Every element read at the system default.** `observe` gave only the app element a 1 s
   messaging timeout. A timeout set on one `AXUIElement` applies to that object alone, so every
   window and descendant was read with the system default (about 6 s), and an element costs a
   dozen reads (role, title, value, description, actions, position, size, enabled, focused,
   selection, children, subrole). One window of a hung app takes more than a minute. Every element
   observe reads gets its own short timeout, never past the read's deadline.
2. **A hung app reached through every element.** An element whose first read times out
   (`kAXErrorCannotComplete` after the read's whole time) is skipped with its subtree, and after
   three such timeouts the read stops: the app is not answering. An instant
   `kAXErrorCannotComplete` (Chromium answers it while it builds its tree) is no timeout. The
   first read that times out is asked once more with 3 s: an app that answers then is slow, not
   hung (a large web area's or outline's first children read), and the rest of the read gives it
   3 s per message, as close to the old behavior as the deadline allows (review of 7015789). The result keeps what was read and says so (`appUnresponsive`,
   `truncated`); when nothing could be read the call fails with `app_unresponsive` (nothing sent,
   a screenshot still works, observe again later). A remote view that hangs (System Settings'
   panes are extensions in their own process) costs its own subtree, not the sidebar.
3. **The deadline checked only between elements.** The traversal deadline was checked when an
   element was entered, so one slow element could run far past it. With every read bounded and a
   timed-out element abandoned at its first read, an element overruns the deadline by at most one
   read.
4. **Reads around the traversal.** The window list, the focused window, the web accessibility
   switch and paired reads' change watching (an `AXObserver` registration per element is an
   Accessibility message too) use the same bounded timeouts and skip elements that timed out.
5. **A paired read holds the action lock.** `includeScreenshot` holds the lock across both tree
   reads and the capture; with (1)-(4) it ends within its 8 s budget plus one read.

### A worker that stops answering its clients

6. **The server gives up, the worker does not.** `worker_timeout` and `worker_disconnected` end
   only the client's connection. The shared daemon keeps running the request, and a request that
   holds the action lock blocks every client of the user, including new servers. Every request
   now carries the deadline its server waits for (`deadlineMs`), measured on the uptime clock,
   which pauses while the Mac sleeps as the client's timers do, so a batch that runs across a
   sleep is not overdue on wake. A daemon watchdog thread checks
   each running request; one still running 10 s past its deadline while it holds the action lock
   or blocks the main thread means the worker is broken: it logs why and terminates itself
   (SIGTERM, so recordings and the Agent Desk restore as on any SIGTERM, then exit). The kernel
   releases the lock, clients get `worker_disconnected` once, and the next request starts a fresh
   worker.
7. **A worker that cannot run its watchdog.** A stopped or deadlocked process runs no thread.
   After a `worker_timeout` the server pings the daemon; the ping is answered on the connection's
   reader thread, never the main thread, so a busy but healthy worker answers it. No answer within
   5 s: the server terminates the daemon (SIGTERM, SIGKILL after 2 s), found by the pid and start
   time the daemon records in its process lock file, checked to be this user's worker executable
   started at that time (a reused pid is never signaled), and the next
   request starts a fresh one. A stdio worker is already killed with its connection.
8. **Killing a healthy worker other clients use.** Only (6) or (7) end a worker: a request past
   its own deadline that holds the lock or the main thread, or a daemon that does not answer a
   ping off the main thread. A slow observe, a long key hold or a wait inside its deadline never
   does.
9. **`action_busy` names nobody.** The lock file records its holder (pid, process start time,
   method, client, since, deadline); a row whose pid now has another start time names nobody. `action_busy` reports `holderPid`, `heldMs`, `method`, `client` and, past the
   deadline, `overdueMs`.
10. **A lock held by a worker no server owns.** Another worker process (a stdio worker, another
    daemon on its own socket) can hold the shared lock. A worker that gets `action_busy` from a
    holder past its recorded deadline plus 10 s, which is this user's worker executable, terminates
    it (SIGTERM, SIGKILL after 2 s) and takes the lock once more. Within the deadline, or for any
    other process, it only reports.
11. **Input held by a terminated worker.** A request ends its own key and button holds when its
    client disconnects; the watchdog and the server act only on a request that no longer reaches
    its own checks. A terminated worker can leave a held key down; the stuck requests seen so far
    (Accessibility reads, captures) hold none.
12. **Tests that wait a minute.** `MACOS_COMPUTER_USE_NATIVE_TIMEOUT_MS` replaces the computed
    transport timeout of every native request (operators and the E2E suite; unset in normal use).
13. **A healthy worker that cannot answer the ping.** Each connection's reader used the shared GCD
    pool. Readers waiting for the main thread (behind a long request) could take every pool
    thread, so a new connection's ping went unanswered and the client ended a healthy worker
    (review of 7015789). The accept loop and every connection run on their own threads.
14. **A caller's own timeout inside a read budget.** A budget sets each element it reads to its
    own timeout and resets the elements it touched to the default when it ends. A caller that set
    a shorter timeout on the same element object (blockers 0.5 s, capture privacy 0.25 s) gets the
    budget's one inside the scope, still bounded by the budget's deadline and its three timeouts,
    and the default after it. No caller keeps such an element past the scope today (each makes
    its own app element and uses it within the call), so nothing changes; a caller that does must
    set its timeout again after the scope (review of 7015789, note 4).

15. **An app that quits during an action.** Its input monitor goes with it, and the action's next
    check reported `intervention_monitor_unavailable` ("Restore Accessibility access") while the
    app was simply gone (smoke-2 2c38b942, Automator). A gone process is now `app_terminated`,
    in actions and in paired reads. The tap goes away with the app's window server connection,
    before the process has exited, so a lost tap is checked against the process for up to 1 s: one
    that ends, turns zombie or is flagged as exiting in that time is `app_terminated`.
16. **A monitor macOS switched off.** macOS disables an event tap whose callback waits too long on
    a busy main thread (a long LibreOffice typing batch; round 4 035f41ba and 6f4073b8, where the
    final capture reported the monitor unavailable with the app running). The tap switches
    itself back on only when that callback runs; a check before that turns it on, counts the gap
    as possible outside input (a fresh read clears it) and says the monitor was briefly off.
17. **A request that raised an Objective-C exception** (BENCHMARK item 100, the System Settings ▸
    Users & Groups hang on macOS 15.6.1). Samples from the OSWorld lab showed the worker's main
    thread idle in its run loop, the connection thread waiting forever for its request, and
    AppKit's marker thread for an exception it swallowed on the main thread
    (`SOME_OTHER_THREAD_SWALLOWED_AT_LEAST_ONE_EXCEPTION`) at the paired read's start. AppKit
    catches an exception raised inside a run loop callout and carries on, so the request never
    replied and none of its Swift cleanups ran: the action lock stayed held (`action_busy` for
    every later action), its read budget's scope stayed open, and every later request on that
    connection waited. The guest's log named it: `NSInvalidArgumentException`, "Invalid number
    value (infinite) in JSON write", raised by JSONSerialization (which `try?` does not catch)
    while the paired read wrote its fingerprint, from an element whose frame was infinite. An
    observe of the native fixture's "NaN Pane" (an infinite size and a NaN origin) timed out at
    60 s the same way before this change. Now:
    - A frame with a non-finite value is no frame (the element is listed without `bounds`), and
      every reply and every comparison is written by a JSON writer that turns such numbers into
      null and says how many in `nonFiniteNumbers` (only a write that raised is rewritten, so the
      common case costs nothing).
    - Each request runs inside an Objective-C `@try` (`native/ObjCExceptions.h`). One that raises
      is answered `native_exception` with the exception's name and reason (also on the worker's
      stderr with its call stack), and the worker puts back what the skipped cleanups would have:
      the read budget's scope, the action lock, the activity indicator and the request's
      bookkeeping. Keys or buttons an input step held when it raised are not released; no input
      step is known to raise.
    - A read budget's scope whose deadline passed more than 30 s ago counts as left behind and
      is replaced, as a backstop.

## Interfaces

- `macos_observe` of an app that answers no read: error `app_unresponsive` (`details.timedOutReads`),
  nothing sent. A tree with parts that did not answer: `appUnresponsive: {timedOutReads, stopped}`
  and a status line in the text output. A paired read (`includeScreenshot`) with any read that did
  not answer fails with `app_unresponsive` instead of pairing an incomplete tree.
- Native protocol: every request from the gateway carries `deadlineMs`, the transport timeout it
  waits for (`nativeRequestTimeout`); a client that sends none gets the same rule computed by the
  worker. `ping` is answered on the connection's reader thread with `{pid}`, never on the main
  thread. The daemon writes its pid into its process lock file (`<socket>.lock`).
- `action_busy` details: `holderPid`, `holderIsThisWorker`, `heldMs`, `method`, `client`, and
  `overdueMs` past the holder's deadline. The lock row and the daemon's lock file carry the
  process start time; times in the row are uptime milliseconds.
- Not covered by E2E: sleep (the suite cannot sleep its VM); the uptime clock is the reasoning.
- `MACOS_COMPUTER_USE_NATIVE_TIMEOUT_MS`: replaces every native request's transport timeout.
- `e2e_stall {ms}`: test workers only (`--e2e-test-grants` on a private transport); holds the action
  lock and blocks the main thread, as a stuck request does.
- `native_exception` (`details.exception`, `details.reason`, `details.method`): a request whose
  handler raised an Objective-C exception (item 17). What it did before is unknown.
- `e2e_raise`: test workers only, as `e2e_stall`; raises an Objective-C exception while it holds a
  read budget, the action lock and an activity frame. `e2e_nonfinite`: test workers only; a result
  with an infinite and a NaN number.

## Verification

`e2e/worker-health.ts` (suite `worker-health` in the test VM), against two native fixtures and
private daemons:

- a stopped fixture (SIGSTOP): `macos_observe` answers `app_unresponsive` within seconds; a paired
  read ends within its budget and lets go of the lock (a click on the other fixture runs); after
  SIGCONT the app reads normally;
- a pane that takes 1.5 s on its first read only is read, and the app is not unresponsive;
- a pane whose Accessibility value takes 4 s on every read is left out, the rest of the window is
  read, and the result says `appUnresponsive`;
- a lock-file row naming a live worker with another start time is not reported as the holder,
  and that worker is not signaled;
- `action_busy` while a batch holds the lock names the batch, its client, pid and held time;
- a worker stopped while it holds the lock past its deadline is ended by the next worker (on
  another socket) that needs the lock, which then acts;
- a stopped daemon is ended after a client's timeout and the next request starts a new one; a
  daemon that times out a request but answers `ping` is kept;
- a request blocking the main thread with the lock past its deadline makes the worker exit about
  10 s after the deadline, and the next action runs on a new worker;
- an element whose Accessibility frame is not finite is listed without bounds, and neither a plain
  nor a paired observe of its window hangs (before the fix the plain observe timed out at 60 s);
- a request that raises an Objective-C exception is answered `native_exception` within seconds by
  the same worker, whose next observe reads the whole tree and whose next click takes the lock;
- a result with an infinite and a NaN number is answered with both as null and
  `nonFiniteNumbers: 2`.

Before the fix (probe on main 1a08713 in the test VM): a plain observe of the stopped fixture took
21 s and a paired one 33 s, holding the lock (a click from another client waited 25 s, then got
`action_busy`); the worker's stack showed `axWindows` and `defaultWindow` reads waiting in
`mach_msg` at the default timeout.
