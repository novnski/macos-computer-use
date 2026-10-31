# Rust worker health failure inventory

Written before implementation. Verification uses the real private VM app and retained
`worker-health` assertions; diagnostics are not transport-generated responses.

- Production or invalid/private-guard launches must never enable fault injection. The decision
  is immutable after engine construction, even if the process environment changes later.
- NaN and infinity must reach the common production reply serializer as real floating-point
  values, become JSON null, and report the exact replacement count.
- A real Objective-C exception must be raised and caught inside one minimal Objective-C frame.
  It must never unwind through Rust. Read-budget, input-lock, request and activity guards must
  then finish through ordinary Rust control flow; the same app must answer and act afterwards.
- A stall must block the actual app main queue and retain the real cross-process input permit.
  Cancelling its client cannot release either while the actual job is still running.
- Health must read the real app PID, birth time, request/lock ownership and acknowledged main
  heartbeat independently of that queue, including seventy concurrent waiting connections.
- Reader admission and actual work admission must remain bounded; refused overflow cannot
  consume the health/control path or accidentally dispatch an action.
- Request deadlines begin at reception and remain registered until actual work ends. Only a
  request ten seconds overdue that owns input or has a genuinely stale main queue may trigger
  the watchdog. A cooperative wait that exceeds a client timeout must not terminate the app.
- Main heartbeat acknowledgement must execute on the actual main thread. Heartbeat/watchdog
  work must park when no request or cleanup ownership remains.
- Watchdog termination uses graceful process shutdown first, then a bounded hard-exit fallback.
  A lock-holder PID is actionable only with matching birth time, UID and worker executable;
  reused PIDs and unrelated processes must never be signalled.
- Diagnostic requests remain internal typed operations, never public MCP tools, arbitrary
  selectors, arbitrary code, or caller-selected processes.

Root owns Cargo/build and VM execution. Evidence must retain request/reply receipts, PID and
timing observations, exception text, lock ownership and subsequent native observe/click state.

## Recovery review fence

A lock deadline does not establish unresponsiveness. Cross-process recovery records the
loaded main Mach-O vnode plus its dyld header address, PID birth/UID, the exact bound
engine socket inode/device and the engine instance. A contender must be the same executable
file and revalidate all recorded ownership before probing and again before each signal.
Only five full seconds without any reply from the verified kernel peer permits recovery;
any response, partial/malformed response, budget shortage or identity uncertainty fails
closed. The retained worker-health recovery scenario also injects an overdue deadline into
a genuine cooperative holder's row and proves that responsive app stays alive.
