# Native click latency on macOS 27

## What was measured

The caller used the packaged `mcu mcp --no-launch` entry point, a private app-owned engine and a real background AppKit button. Each sample observed the current count, clicked once, checked the returned observation, read the count from the fixture's own file, and checked the foreground app. The host ran on arm64. All UI actions occurred inside the reusable macOS 27 VM.

The investigation joined 168 archived samples from `4dede4a5` and `05fd314b` to their fixture events and engine spans. Checkpoint `9ef0818c` restored the baseline transport and supplied the source for three diagnostic runs of 84 clicks each. They timed the boundaries between Rust, macOS Accessibility, the target app's callback, the file lock, successor polling and the socket reply. Instrumentation was confined to the diagnostic build. The final comparison uses ordinary app builds with the original fixture.

## Findings in priority order

| Source at the checkpoint | What the traces establish | Change |
| --- | --- | --- |
| `transport_wire.inc.rs:247,311,326` | After completion, each request could wait for a 50 ms peer-monitor poll before sending its reply. Four calls cost a combined median of 169.47 ms in joins, p95 180.64 ms. | Wake the reader after work completes. Send the terminal reply before joining the monitor. During work, peer disconnects still cancel the request. |
| `transport.rs:224` | An empty nonblocking accept slept for 10 ms. Across the four engine calls in an interaction, connect-to-dispatch time totaled 34 ms at the median. This interval includes scheduling and decoding. | Wait on the listener and a private shutdown socket. Either can wake the host. |
| `native_base.inc.rs:244,333`, `native_desktop_focus.inc.rs:75`, `native_actions.inc.rs:280` | AX-only validation and reads ran the full permission report. Screen Recording preflights alone totaled 12.9 ms at the median per click span. The foreground guard also enumerated the application inventory to select one PID. | Check live AX trust at those boundaries and resolve the foreground PID directly. Full permission reporting still checks every configured grant. |
| `action_lock.rs:84`, `action_lock_health.rs:23,44` | Acquiring the lock usually took less than 1 ms. One release spent 537 ms inside the metadata-clear interval. The median clear took 0.05 ms. | Write a reusable padded JSON record while holding the existing flock. Blank it before unlocking. Short writes fail acquisition. Oversized records retain variable-length handling. |
| `native_actions.inc.rs:26`, `e2e/BatchFixture.swift` | The synchronous AX action took about 101 ms at the median. A 529.44 ms call overlapped a 529.22 ms target callback. In the detailed run, a 98.66 ms fixture callback spent 98.50 ms writing fixture state. These observations came from different trials. | Preserve one dispatch. Include native action duration in the benchmark so callers can distinguish a slow target from a slow reply. |
| `service_observation.inc.rs:188,300` | All 168 archived clicks settled after two reads. In a diagnostic run the two reads took a combined median of 54 ms, plus 79 ms of quiet wait. Serialization and compact result shaping each took less than 0.15 ms at p95. | Keep confirmation semantics. Join native action, engine and successor timings to each trial after its timer stops. |
| `service_compatibility_input.inc.rs:175` | The refusal for a windowless target named a removed JavaScript command. | Refer agents to the native full-profile `macos_secondary_action` with a fresh observation and element ID. |

The specific 1,509 ms archived interaction spent 1,300 ms in the engine action. The fixture received the input 18 ms into that span. Approximately 1,121 ms then elapsed before successor polling started, and polling lasted 160 ms. The original trace has no inner timestamp for that 1,121 ms. The measured causes in fresh trials cannot identify its exact cause retrospectively.

One diagnostic trial spent 451 ms entering focus protection. The detailed follow-up did not reproduce that stall. Normal foreground inventory selection took about 0.52 ms, so eliminating its scan cannot by itself explain the 451 ms observation.

## Reproduce

Run `bun run vm verify --suite native-interaction-loop --suite rust-engine-ipc` for the fixture and socket. The focused suites `rust-engine-read-cancel`, `rust-press` and `rust-engine-lifecycle` exercise disconnect, single dispatch, concurrent ownership and the terminal shutdown reply. All use the same macOS 27 guest. For timing comparisons, alternate checkpoint and candidate order in one guest session and reverse it in a second session. Compare twenty warm trials per launch and report the first trial separately.

Each benchmark sample records `nativeActionMs` from target validation through native AX return, `engineActionMs` for the containing engine action, `inputWaitMs` for acquiring input ownership, and `successorPollMs` / `successorReads` for polling within that action. Absent polling is recorded as null. These nested durations overlap. The trace ID identifies the original engine span.

## Measured result

The final arm64 development build and the checkpoint ran in eight launches in the same guest session, ordered ABBA followed by BAAB. Each build contributed four first trials and 80 warm interactions. All 168 clicks incremented the fixture exactly once, returned the new count, used two successor reads and preserved foreground identity.

| Warm metric | Checkpoint | Final build |
| --- | ---: | ---: |
| Verified interaction, median | 457.28 ms | 251.06 ms |
| Verified interaction, p95 | 747.58 ms | 262.94 ms |
| Slowest verified interaction | 1,025.52 ms | 298.76 ms |
| Public observe, median | 121.88 ms | 20.51 ms |
| Public click, median | 333.58 ms | 230.52 ms |
| Engine action, median | 254.06 ms | 227.49 ms |
| Engine action, p95 | 420.09 ms | 238.75 ms |
| Input acquisition, p95 | 4.00 ms | 2.00 ms |

The final build reduced the verified median by 45.1% and p95 by 64.8% in this session.

The final build reached 298.76 ms on its slowest warm interaction. Input acquisition took 45 ms, native validation and AX dispatch took 104.91 ms, and successor polling took 123 ms. Its trace ID is `fb2af52e-8775-43cd-b744-a0258f393f0c`. The checkpoint maximum in the same session was 1,025.52 ms. A preliminary build had a 1,028 ms interaction and a 255 ms median. Tail latency varied across launches.

The Rust formatter, workspace Clippy, both mixed client/owner combinations, both same-version controls, peer-disconnect cancellation, native press, graceful shutdown and all 15 batch-transport cases passed. A separate reader sampled 87 valid owner records across 3 acquisitions and confirmed that the idle record was blank. The first shutdown attempt in a preliminary session stopped at a fixture guard that rejected the temporary path. Its canonical-path retry and the final run passed. In the final compatibility run the previous owner missed the five-second launch readiness check before a client connected. Repeating that exact mixed-version check in a fresh guest session passed. A concurrent-press trial also exposed a fixture issue. Its two presses arrived 962 ms after a 750 ms observation was published, while an awaited progress-file write was on the test path. Both requests were refused before input. Removing progress-file writes during live authority kept the expiry and exactly-once checks intact. The corrected suite passed twice against the final binary.

### Isolating the input lock

Eight additional launches compared the final implementation with the same optimized engine using the original lock bookkeeping. Only `action_lock.rs` and `action_lock_health.rs` differed in runtime source. Each variant contributed 80 warm interactions.

| Warm metric | Truncate the record | Reuse the record |
| --- | ---: | ---: |
| Verified interaction, median | 262.44 ms | 261.83 ms |
| Verified interaction, p95 | 420.12 ms | 431.69 ms |
| Input acquisition, p95 | 0.00 ms | 30.00 ms |
| After successor polling to engine return, p95 | 7.41 ms | 0.34 ms |

A separate counterbalanced file test ran 1,024 warm operations per mode on guest storage. Median publication took 4.75 µs with truncation and 1.42 µs with reuse. Median clearing took 3.96 µs and 1.12 µs respectively. The reusable record shortened the p95 interval from successor polling to engine return while the two versions had similar end-to-end medians. Input-acquisition p95 was higher with reuse in this session. Both versions of the app still perform synchronous I/O. These measurements establish the difference in ordinary file-operation cost and leave the frequency of rare filesystem stalls unresolved. An earlier lock-only session was discarded when the final staged client failed its input checksum. The reported repeat verified the original inputs and the exported fixture receipts.

The uncompressed app grew from 35,380,117 to 35,411,892 bytes across the same 14 files. Both bundles were ad-hoc signed for private guest comparison.

[Measurements, trial hashes, product identities and verification receipts](2026-11-25-click-audit.json)
