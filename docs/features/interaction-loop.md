# Native interaction loop

Run the local fixture on the reusable macOS 27 guest.

```sh
bun run vm verify --suite native-interaction-loop
```

This opt-in suite has a fixed zero-dollar cost. It reuses the production AppKit
fixture and a fresh instance of the packaged app's engine host. The Rust driver
launches the bundle's public `mcu mcp --no-launch` on that private socket. It
refuses an embedded migration probe and verifies the observed PID and bundle ID
before clicking the unique Increment button.

Each trial observes the current count, clicks once and checks the successor for
the expected count and fresh observation authority. When the successor cannot
confirm the new count, the driver observes once more. It verifies the count
against the fixture's independent state file and compares foreground app
identities across the trial. Any error stops the run without replaying a click.

The suite's `report.json` records owner process startup and the signed product
identity. Its `interaction.json` records MCP initialization, the first trial,
20 warm trials, nearest-rank p50 and p95, and extra observations. Each sample
retains its engine trace ID, native action duration, engine action duration,
successor polling duration and read count. The Rust driver reads the private
owner trace after the trials. The end-to-end
sample includes observe, click, any extra observation, and independent count
verification. Foreground checks and fixture compilation are outside that timer.
Process startup is measured with the current OS caches. These measurements do
not establish installation, upgrade, production latency bounds, or a speedup on
their own. The receipt identifies whether the selected bundle is installed in
the user's Applications directory.

Batch this suite with `--suite rust-engine-ipc` when changing the engine wire
contract. The VM gate runs both suites in one guest session.

## Checkpoint comparison

On the macOS 27 arm64 VM, checkpoint `4dede4a5` had a warm median of 454 ms and
p95 of 614 ms. The engine-envelope extraction at `05fd314b` measured 492 ms and
661 ms. Each build contributed 80 warm interactions across two counterbalanced
sessions (ABBA, then BAAB). Every trial confirmed exactly one increment and
preserved foreground identity. All 160 warm trials confirmed the updated count
from the action response. No model or external service was called.

The extraction passed both mixed client/owner directions and both same-version
controls. Its uncompressed arm64 app grew by 16,352 bytes. The checkpoint wire
implementation stays on main. The extracted envelopes are available on
`novnski/engine-wire-boundary-experiment`. A future client split can replay
this workload and the mixed-peer checks before promotion. The current experiment
did not remove the embedded migration engine from the server.

[Per-run timings, package sizes and verified receipt hashes](../benchmark/2026-11-25-native-interaction.json)

[Native click audit, source locations and repeatable verification](../benchmark/2026-11-25-click-audit.md)
