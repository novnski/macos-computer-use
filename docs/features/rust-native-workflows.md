# Rust native batches, waits and inline workflows

The migration-probe catalog exposes `mcu_rust_batch`, `mcu_rust_wait` and
`mcu_rust_workflow`. This is a bounded native AX execution subset. It does not
replace the TypeScript [batch](batch.md), [wait](waits.md) or compiled
[workflow](workflows.md) contracts.

## Supported contract

`mcu_rust_batch` and `mcu_rust_workflow` accept the same object:

```json
{
  "observation_id": "a fresh one-use observation UUID",
  "name": "reviewed native flow",
  "timeout_ms": 10000,
  "steps": [
    {"kind": "press", "identifier": "batch.increment"},
    {"kind": "set_value", "identifier": "batch.name", "text": "Example"},
    {"kind": "wait", "condition": {"kind": "element_value", "identifier": "batch.name", "equals": "Example"}, "timeout_ms": 1000}
  ]
}
```

The optional name is a report label (at most 80 UTF-8 bytes), not a path. There
must be 1–32 steps; the whole run has a 1–60000 ms budget (default 30000),
including native validation, paired observations, waits and cleanup. Each action
uses an exact AX identifier (1–256 bytes) that must match one current element.
An action refuses an incomplete initial tree, whose omitted rows could contain
another match. A leading wait can replace it with a complete matching read.
Deadlines are cooperative for synchronous native dispatch: if a call outlives
its budget, delivery is uncertain and the run never retries that call.
The MCP deadline starts before queueing the blocking engine task; the default
remote transport cap is 65 seconds so it can carry the full run budget. An
explicitly configured shorter transport cap still takes precedence.
The local engine socket carries a same-boot monotonic deadline so frame queueing
cannot restart that budget. An expired frame is refused without consuming authority.
`ax_action` additionally accepts `action: "press" | "increment" | "decrement"`.
`set_value` is limited to 16384 UTF-8 bytes and retains the single-action secure
field, settable text and target-revalidation checks.

All syntactic step validation runs before the initial observation is consumed.
At run start that public authority is retired and replaced by a private one-use
authority. Each action consumes its current authority immediately before native
dispatch. The next step can use only the complete successor issued by that
action; it resolves its identifier against the successor, never an old row ID.
A successful wait likewise consumes the preceding authority and grants only its
fresh matching observation. A stopped run retires all its internal authority.

Every Rust native mutation, including single tools, uses one nonblocking OS file
lock per UID at `/private/tmp/macos-computer-use-rust-action-<uid>.lock`. The lock
is held across the entire sequence and its waits. Independent embedded engines
and the app-owned engine coordinate even with different `TMPDIR` environments.
A concurrent mutation returns `action_busy` without consuming its authority.
The lock is a regular, owner-only file, opened without following a symlink; it
is never unlinked on release. This lock coordinates Rust engines; it does not
claim to coordinate the separate Swift worker or external automation.

## Waits

`mcu_rust_wait` accepts `app`, `condition` and optional `timeout_ms` (default
5000; range 1–30000). Conditions are `element_exists`, `element_absent` and
`element_value`, each with an exact `identifier`; value equality also requires
`equals` (at most 4096 UTF-8 bytes). Existence and value equality require a
unique match. Secure values never satisfy equality. Absence requires a complete
tree read; a truncated or unresponsive read cannot prove a condition.
String equality checks the existing private full-value fingerprint, so a capped
public AX value cannot turn a longer string into a false exact prefix match.

The target is resolved once to a PID. Reads are passive and capped at 1300 ms
each, sharing the bounded AX worker pool with paired action reads. Polling waits
50 ms between reads and checks cancellation, the request deadline, operator
Stop/Pause and the original intervention generation at least every 25 ms while
awaiting a read. Detached late AX replies cannot insert authority or send input.
These automatic reads never acknowledge intervening external input.

The result has `met`, `reason` (`met`, `timeout` or `read_unavailable`), `checks`,
`elapsedMs` and matching `observationId`/`elements`, or null authority on timeout.
A standalone wait sends no input and does not acquire the action lock.

## Handoff and replay

Sequences return `runId`, optional name, `status`, attempted `steps`, `stoppedAt`,
`elapsedMs` and final authority only on completion. Each attempted step reports
its index, status, delivery (`dispatched`), action effect or wait check count,
and an error code when available. `dispatched: null` means delivery is unknown.
A late AXPress reports null here, while the direct action result keeps `dispatched: true` with `lateAction`.
No later step is attempted after the first stop; later steps are absent from
the report rather than presented as attempted.

Statuses are `completed`, `diverged`, `uncertain`, `interrupted`, `cancelled`
and `timed_out`. Missing or ambiguous targets and unmet waits diverge. A native
call with unknown delivery, a lost/incomplete paired observation, or an action
that provides no fresh successor stops as uncertain. A successful no-op press
can therefore stop the run: it does not grant invented successor authority.
An operator or external-input stop terminates the run; a stop discovered after
native dispatch remains uncertain. Cancellation is cooperative and queued work
checks it before dispatch. The remote client also closes the active request on
cancellation, so a full engine connection limit cannot discard that stop. The
host refuses dispatch if its peer-disconnect monitor cannot be installed.
Lost or oversized remote batch/workflow replies retain unknown delivery and an
explicit observe/no-replay handoff. No action or whole run is retried automatically.
Observe again before deciding what follows an incomplete run.

The workflow tool executes the reviewed steps supplied inline and returns this
handoff report. Recording, demonstration capture, persistent workflow storage,
parameters/templates, semantic self-healing, JavaScript/file execution, browser
steps, pointer/key routes, foreground leases, captures and arbitrary expectations
are unsupported. Unknown step kinds or fields are rejected before dispatch.

## Repeatable verification

Review regression cases, recorded before the follow-up implementation:

- A complete starting tree can grow past its row limit after the final action.
  A limit/depth-truncated successor must stop that action as uncertain, retire
  its authority and return no elements, even when there is no later step.
- Eight open engine connections can fill the socket admission limit before a
  separate cancellation frame is parsed. Cancelling the original request must
  also close its peer connection, stop the active run and release the action
  lock; a fully queued frame from an already closed peer must send no input.
- A socket can lose the reply after the native fixture has already received a
  workflow action. Transport failures after sending a batch/workflow must retain
  unknown delivery and an explicit observe/no-replay handoff.
- An initial limit/depth/structural truncation can hide a second identifier match.
  An action must refuse that incomplete selector tree before dispatch; a complete
  tree containing duplicate identifiers must also refuse without choosing a row.
- Request admission must start the sequence/wait deadline before blocking-pool
  queueing. Cancelling a queued remote call must invalidate its local control too.
  The default remote transport budget must accommodate the full 60000 ms sequence.
- BatchFixture's ordinary reset preserves its cumulative input counter. Workflow
  scenarios need a separate explicit counter reset so zero-delivery assertions
  remain independent evidence, rather than passing a translated count.
- The foundation catalog assertion must include the three newly published tools;
  checking their presence only in the workflow suite cannot keep that gate green.

Run only in the test VM through the shared lock:

```sh
"$HOME/Library/Application Support/macos-computer-use/e2e-lock.sh" bun scripts/vm-e2e.ts run mcu-macos-27 rust-workflows
```

The suite refuses to run without `MACOS_COMPUTER_USE_E2E_VM=1`. It drives the
native BatchFixture through two independent Rust MCP server processes with
different temp directories. It checks a chained value/press/wait sequence,
panel workflow, consumed starting authority, first divergence, wait and run
deadlines, process-shared exclusion, cancellation and delayed unknown delivery.
It writes `artifacts/rust-workflows-<stamp>/report.json`, the fixture's independent
delivery state, per-server traces and stderr. A pass line names that artifact.
Selector regressions prove that a limit-hidden duplicate and two fully observed
matches send no input, and a final action that changes the native counter while
growing beyond the row budget grants no successor authority. A reply-dropping
socket proxy proves delivered input remains unknown to a client that lost its
handoff. Idle peers, opened one at a time until the engine replies `engine_busy`, saturate
engine admission while the MCP server stays alive. Pacing matters because the host limit of 128
equals the macOS listen queue: a burst overflows the queue first, and Bun reports that failed
connect as `ENOENT` while the engine and its socket are both still present. Explicit cancellation must close the active request socket and release the process-shared action
lock. A separate saturated server-disconnect case proves peer-EOF cleanup without presenting it
as cancellation evidence. SIGTERM can end that call two truthful ways, because rmcp drains handler
replies for up to 2 s after its loop is cancelled: the connection closes, or the client receives
the run's own `isError` reply saying delivery is unknown. The case accepts only those, then checks
that no later input ran and the lock is free. An app-owned-engine case waits for native panel transitions
at 18 and 36 seconds, then presses once, exercising a run beyond the old remote cap.
That lane also checks expired queued frames and cancellation before a later step.
Static checks do not certify these runtime cases; the central VM lane supplies
the runtime verdict.

## Completion evidence

The exact-source canonical gate is
`~/Library/Caches/mcu-vm/mcu-macos-27b/out/2026-10-21T10-18-58-693Z/summary.json`.
It passes `rust-workflows` in 60 seconds, `rust-pointer-cleanup` in 10 seconds and
`rust-pointer-foreground` in 36 seconds. The final workflow result includes the saturated
live-server cancellation and separate disconnect scenarios. The pointer suites also wait for the
terminal OS action-lock handoff before asserting that consumed authority is stale.

The broader 36-suite compatibility gate is split, not represented as a clean matrix. Integrated
run `2026-10-21T09-42-51-680Z` passed 22 of 23 reached suites; its only failure was a pre-action
D2 fixture with `active: false`, and cold isolated D2 passed in 45 seconds at
`09-51-44-404Z`. The remaining focus, lease, key, drag and pointer suites passed across
`09-53-50-959Z`, `09-57-57-538Z`, `10-07-53-035Z`, `10-10-07-421Z` and the canonical gate
after the two post-cancellation lock-handoff assertions were corrected. The pushed baseline
`e3de385` also
passed the foreground-lease comparison at `10-04-54-071Z`, distinguishing the new explicit OS
lock handoff from an input-cleanup regression. No UI or E2E suite ran on the host.
