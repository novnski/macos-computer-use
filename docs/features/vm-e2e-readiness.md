# VM E2E readiness

`scripts/vm-e2e-host.ts` starts the long-lived Tart test VMs and uses the guest agent only after a
bounded readiness check. Readiness authorizes checkout sync and the existing status/run checks; it
is not product, fixture or suite evidence.

## Failure inventory

1. A running Tart process can have an unavailable guest-agent control socket. Each harmless
   `echo ready` probe needs its own deadline so one blocked `tart exec` cannot defeat the boot
   budget.
2. A timed-out probe is not readiness and is not a suite result. Retry it within the existing
   240-second boot budget without touching another VM.
3. If the budget expires, stop that VM and report the readiness failure. Do not leave an orphaned
   guest consuming a macOS slot, and do not proceed to sync, permissions or E2E commands.
4. A successful readiness probe only authorizes the existing sync/status/run checks; every later
   stage retains its own failure and artifact contract.

## Run interruption inventory

1. The suite script runs from Terminal in the guest. Interrupting the host-side `tart exec` does
   not automatically stop that Terminal shell, so it can continue driving UI after the gate ends.
2. SIGINT or SIGTERM must terminate the exact stamped `run.command`, its descendants and only the
   test worker/fixture/server processes in that VM. A broad host or user-process kill is forbidden.
   Separately, a new session stops the guest's idle Terminal when no session is running, to clear
   its windows (see [the reusable VM guide](reusable-vm.md)).
3. Interrupted runs must not write `DONE` or a passing summary. Their partial logs and artifacts
   remain evidence, while the next run starts without an older worker holding action state.
4. SIGKILL cannot run cleanup; operators must still perform guest process readback after an
   externally forced stop.
