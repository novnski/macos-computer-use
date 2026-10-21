# Rust telemetry and diagnostics (RM-071)

Local telemetry is metadata only. No arguments, results, text, paths from user operations,
clipboard values, accessibility values, screenshots, URLs, credentials or panic payloads are
accepted by the event API. Correlation labels are supplied explicitly by the benchmark operator;
they must not contain user content, even when they satisfy the label character filter.

## Failure contract and VM evidence

The `rust-telemetry` VM E2E must cover these failures before this lane is promoted:

1. Two writers select the same trace path: they receive exclusive, separate files and neither
   rotates the other's active file. Symlinks, nonregular files and broad file permissions fail
   closed, including the owner and terminal files. Dropping producer handles keeps the writer's
   ownership lease until its queue and buffered sink finish draining.
2. A bounded queue fills: producers return without disk I/O, cumulative drops never reset, and
   pending drops remain observable even when there is no subsequent event. Concurrent producers
   racing shutdown are either drained before its acknowledgement or counted as dropped.
3. A writer cannot write or flush: flush/shutdown reports failure and counters record the fault.
   Rotation never removes a file owned by another running writer.
4. A panic aborts the process before its async queue drains: a synchronous, bounded terminal
   record survives without its payload, source path or backtrace. Clean and error returns leave
   one terminal record too. SIGKILL, power loss and an unwritable filesystem cannot guarantee one.
5. A gateway call crosses daemon, MCP server and engine socket: one trace ID and its parent span
   chain survive every boundary, starting with valid incoming gateway metadata and including
   run/suite/task/episode labels. Invalid metadata is
   discarded; it cannot change action arguments, authorization or results.
6. Diagnostics read malformed, oversized, symlinked or content-bearing files: work remains
   bounded, failures are counted, and the exported summary copies only fixed numeric counters.
7. A prior process leaves an unfinished final record: restart removes only that uncommitted
   suffix, preserving earlier complete records in both the event and terminal logs. Recovery
   scans at most 16 KiB and refuses a larger unterminated suffix rather than scanning the file.
8. Stderr is an unread pipe: returning or panicking must still leave a terminal file and exit
   within the shutdown budget. The E2E uses an owner-only FIFO that the parent holds open without
   reading; a child-process pipe may be drained internally by the JavaScript runtime and is not
   valid backpressure evidence. Terminal stderr output is best effort and must never wait for the
   asynchronous writer's stderr lock or for space in its pipe.
9. A known MCP tool returns `isError: true`: gateway proxy and daemon spans report `error`,
   preserving the response and the trace chain through the server and engine.
10. A diagnostic input ends without a newline, including a valid JSON object or a scan-limit
    cutoff: only newline-terminated records contribute counters, and `truncated` is true. A
    trailing partial record must not manufacture clean-exit evidence or malformed-record counts.
11. RM-043 wait, batch and workflow calls preserve incoming trace metadata across gateway,
    server and engine, including refusals for a missing app or stale observation authority.
    Their server spans use fixed operation labels; telemetry does not change the request,
    authority consumption, deadline, cancellation or action result.
12. RM-044 menu, display-capture, recording-status and passive-permissions routes preserve the
    same incoming metadata and complete parent chain. Their server spans use fixed operation
    labels even when the engine refuses the requested resource; no route creates a fresh root.

Only the orchestrator runs the suite in a lab VM. The receipt records the exact binary hashes,
trace filenames, outcome counts, correlation checks and terminal records. Raw logs stay in the
artifact's owner-only `private/` folder; the diagnostics summary contains no raw events.

## Versioned contracts

Telemetry records are explicitly **schemaVersion 2**. Existing event names, timestamps, trace and
span UUIDs, parent IDs, run/suite/task/episode labels, fields and `droppedBefore` keep their meaning.
`processInstanceId` is a fresh UUID for each writer, `buildVersion` is the package version, and
`droppedTotal` is cumulative for that writer. The migration-status tool reports telemetry schema 2.
Diagnostic manifest schema 1 accepts telemetry schemas 1 and 2 and counts unknown versions.

`Telemetry::stats()` returns cumulative queue drops, pending drop markers, records handed to a
configured sink, writer errors, queue capacity and a bounded queue high-water estimate. A record
handed to a buffered file is not yet durable; `flush` and `shutdown` acknowledge only after the
buffer flush, and return false after an I/O error or timeout. Producers never perform disk I/O.
Queue capacity is clamped to 1..65,536, each event accepts at most 32 caller fields, log size is
4 KiB..128 MiB, and retention is at most 32 rotated files. Defaults remain 4,096 events, 8 MiB
and eight rotated files. Rotation failure disables that file sink and is visible in counters.

Each canonical file and its terminal companion have owner-only lock files held for the process
lifetime. A competing process selects `<path>.<component>.<pid>.jsonl`; an additional collision
fails explicitly. Logs, locks and terminal files refuse symlinks, hard links, nonregular files and
group/world permissions. Rotation locks every destination before touching it. A terminal log is
reset at startup once it reaches 64 KiB; one bounded terminal record per process can extend that
limit slightly. Normal and early error returns use a process guard. A panic hook writes only a
fixed reason and counters through the preopened terminal descriptor, then syncs it. A C exit hook
covers `std::process::exit` with reason `unknown`; exit status cannot be recovered in that callback.
SIGKILL, direct abort, default fatal signals, power loss and terminal-file write failures can leave
no terminal record. A missing terminal record is not proof of a clean exit.

On restart, event and terminal logs discard an unterminated suffix before accepting new records.
Only the final 16 KiB are read; a larger suffix without a newline fails startup unchanged. Earlier
complete records survive. A synchronous terminal record is guaranteed only as far as the private
file sink permits. Its stderr copy is best effort: busy telemetry writers, pipes, sockets and
endpoints not immediately writable are skipped so stderr backpressure cannot prevent exit.

Ownership coordinates cooperating writers in the private directory. Advisory locks are not a
security boundary against another process running as the same user that replaces directories,
log paths or lock files while a writer is active. Owned paths must remain in place. Inherited
telemetry handles and hooks are unsupported after `fork` without `exec`: the writer thread and
process UUID cannot be shared with that child. Product subprocesses use spawn/exec and create a
fresh writer in the new executable.

The gateway passes version 1 of `dev.novnski.macos-computer-use/trace` in MCP `_meta`, outside tool
arguments. The daemon and server create child spans with the same trace UUID. The server scopes
the incoming trace to one asynchronous request; concurrent clients cannot overwrite each other's
context. The existing engine socket already transports the typed trace. Unsupported metadata or
invalid labels fall back to a fresh request trace. Labels are not authorization, action IDs or
deduplication keys, and never cause action replay.
Gateway proxy and daemon spans classify an upstream `isError: true` response as `error` with the
fixed code `tool_error`; they preserve that response rather than turning it into a transport fault.

`diagnostic_manifest(&[PathBuf])` is the public Rust API for the future RM-062 diagnostics command;
this lane does not claim that command is delivered. It scans only caller-selected paths: at most
64 files, 4 MiB per file, 64 MiB total and 16 KiB per record. It returns per-file numeric counts,
readability/truncation flags and input-list indexes. The caller keeps the index-to-file mapping in
its private manifest; exported summaries contain no paths, labels, arbitrary keys or raw events.
Only newline-terminated records are committed. An unterminated scanned suffix sets `truncated`
and contributes no counters, even when it contains valid JSON or ends exactly at the scan limit.
Rotation can truncate an episode's history, and numeric maxima are per scanned file, not a sum
across repeated terminal snapshots. Schema-1 `droppedBefore` markers are summed within a scanned
file because that schema had no cumulative drop counter.

Unknown gateway tool names use fixed span labels. Writer faults emit at most one complete v2
`writer_error` record to stderr; repeated failures remain in counters. A record larger than the
configured file bound is refused by that file sink and counted as a writer fault.

## Integration with D3 and RM-025A

The integration retains D3's optional `disable_substitutions` argument, independent owner startup,
abandoned-journal recovery and packaged `mcu-substitution-guard`. It also retains RM-025A's exact
`window_id` capture argument and ScreenCaptureKit result metadata. Request correlation changes only
MCP `_meta` and telemetry; it does not alter either tool's argument or result contract.

The foundation VM suite must reject a stale D2-only schema expectation: D3's Boolean option is
published and accepted, and a nonexistent observation must return `stale_observation` before any
target access or preference suspension. The telemetry probe remains a VM fixture under `build/`,
outside the distributable product list. Central verification includes `rust-telemetry`,
`rust-foundation`, `gateway-rust`, `rust-engine-ipc`, `rust-type-text-d3` and `rust-capture`.

RM-071 is complete at integration/E2E head `db2b4f2`. The exact-source `mcu-macos-27b` telemetry
gate passes in 7s at
`~/Library/Caches/mcu-vm/mcu-macos-27b/out/2026-10-21T17-25-40-560Z/summary.json`.
Its repeatable `result.json` records schema 2, exact binary hashes, emit p95 4.041 microseconds,
clean/error/panic terminal evidence, a 2ms child-exits-before-drain cleanup receipt, and four-span
gateway/server/app correlation for observe, wait, batch, workflow, menu, display capture,
recording status and permissions. The exact-final 13-suite transport/cancellation/native-route
regression passes completely at `2026-10-21T17-26-59-224Z/summary.json`.

RM-072 depends on RM-080 and RM-071 and still owns comparative startup, gateway, resource,
idle-process and telemetry-overhead gates; this suite's producer p95 check does not complete it.
RM-084 depends on RM-082 and RM-071 and owns runner consumption of the versioned traces and
correlated phase breakdowns in a smoke round. The diagnostic manifest API remains a dependency
for RM-062, not a delivered doctor command.

## Verification

Build and static checks can run on the host. Runtime evidence is VM only:

```sh
bun run build
bun run check
bun run check:rust
bunx tsc -p eval --noEmit
"$HOME/Library/Application Support/macos-computer-use/e2e-lock.sh" \
  bun scripts/vm-e2e.ts run mcu-macos-27 rust-telemetry rust-foundation gateway-rust rust-engine-ipc
```

The subprocess fixture is compiled to `build/rust-telemetry-probe` and is not a distributable
product. The suite checks the 250 microsecond producer p95 gate under an overflowing queue and
leaves `result.json`, `diagnostics.json`, binary hashes and private traces. The completion claim
above comes from the retained VM artifacts, not from authored coverage alone.
