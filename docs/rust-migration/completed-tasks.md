# Rust migration completed-task ledger

Append-only completion ledger for the canonical [task tracker](../RUST-MIGRATION-TASKS.md).
Completed rows move here only after implementation, host checks, VM evidence, documentation, commit
and push. Reopening work requires a new follow-up task or an explicit status change in the canonical
tracker.

## Completion evidence carried from the tracker

- `RM-040B1`: full matrix
  `~/Library/Caches/mcu-vm/mcu-macos-27/out/2026-10-19T19-14-59-150Z/summary.json`; final split
  `~/Library/Caches/mcu-vm/mcu-macos-27/out/2026-10-19T19-22-28-118Z/summary.json`.
- `RM-015A`: focused `2026-10-19T19-37-29-578Z`; full matrix `2026-10-19T19-38-47-522Z`;
  final focused `2026-10-19T19-45-49-346Z` under the VM output root.
- `RM-015B`: headed `2026-10-19T19-55-28-153Z`; lifecycle set `2026-10-19T19-56-48-128Z`.
- `RM-015C1`: focused `2026-10-19T20-06-20-409Z`; full matrix `2026-10-19T20-07-42-395Z`.
- `RM-015C2A`: focused `2026-10-19T20-18-55-083Z`; full matrix `2026-10-19T20-20-09-440Z`.
- `RM-015C2B`: full matrix `2026-10-19T20-55-21-841Z`; final split `2026-10-19T21-02-42-505Z`.
- `RM-015C3`: connected mode `2026-10-19T21-09-41-580Z`; full matrix `2026-10-19T21-11-01-418Z`.
- `RM-037A`: focused `2026-10-19T21-22-07-201Z`; full matrix `2026-10-19T21-23-23-812Z`.
- `RM-037B`: focused `2026-10-19T21-35-15-771Z`; full matrix `2026-10-19T21-36-32-002Z`.

All timestamp-only paths above are under
`~/Library/Caches/mcu-vm/mcu-macos-27/out/<timestamp>/summary.json`.

## Completed tasks

| ID | Status | Depends on | Completed work | Evidence / commit |
|---|---|---|---|---|
| RM-000 | complete | — | Establish canonical task tracker, status contract and resume protocol. | Tracker system; `83a0f66`. |
| RM-001 | complete | — | Record target architecture, failure modes, privacy, deletion and performance gates. | `docs/RUST-MIGRATION.md`; `22c0c91`. |
| RM-010 | complete | RM-001 | Cargo workspace, typed protocol, bounded local telemetry, guarded Rust MCP probe and build integration. | `22c0c91`; `rust-foundation`. |
| RM-011 | complete | RM-010 | Rust per-session gateway broker with isolation, serialization, cancellation, crash recovery and idle expiry. | `22c0c91`; gateway artifact. |
| RM-013 | complete | RM-010 | Standalone GPUI preview with OCR-visible UI, passive permissions and clean VM lifecycle. | `07fae25`; `rust-app`. |
| RM-015 | complete | RM-015A, RM-015B, RM-015C | App-owned engine and typed private transport across connected MCP servers. | `eac51f6`; connected/full matrix `2026-10-19T21-11-01-418Z`. |
| RM-015A | complete | RM-010, RM-013 | Bounded framing, private app-hosted socket and remote engine client. | `9d8d987`; full matrix `2026-10-19T19-38-47-522Z`. |
| RM-015B | complete | RM-015A | Engine host integrated with real GPUI lifecycle and quit cleanup. | `cfb0805`; `2026-10-19T19-56-48-128Z`. |
| RM-015C | complete | RM-015C1, RM-015C2, RM-015C3 | Deadlines, cancellation, disconnect, shutdown and connected-mode enforcement. | `eac51f6`; `2026-10-19T21-11-01-418Z`. |
| RM-015C1 | complete | RM-015B, RM-040B1 | Request budgets and host-shutdown cancellation with pre/post-dispatch outcome separation. | `ba45205`; `rust-engine-deadline`. |
| RM-015C2 | complete | RM-015C2A, RM-015C2B | Correlated cancel frames and disconnect cancellation. | `14f4b9d`; 17-suite matrix. |
| RM-015C2A | complete | RM-015C1 | MCP cancellation for running held physical input. | `6ad6815`; `rust-engine-deadline`. |
| RM-015C2B | complete | RM-015C2A | Full remote catalog cancellation, safe-read checkpoints and peer-HUP cancellation. | `14f4b9d`; `rust-engine-read-cancel`. |
| RM-015C3 | complete | RM-015C2 | Connected server requires app-owned engine; embedded engine is migration-only. | `eac51f6`; `rust-engine-ipc`. |
| RM-020 | complete | RM-010 | Passive permission, platform, frontmost and running-app discovery. | `07fae25`; `rust-foundation`. |
| RM-021 | complete | RM-020 | Bounded multi-window AX traversal and geometry validation. | `e1cd068`, `8f57d34`, `61e76cb`; `rust-observe`. |
| RM-022 | complete | RM-021 | Bounded scalar values and secure-field privacy. | `bada844`; `rust-values`. |
| RM-023 | complete | RM-020 | Focused-window Quartz capture and MCP image output. | `26124fc`; capture artifact. |
| RM-030 | complete | RM-021 | Bounded expiring single-use observation authority. | `361fe1e`; `rust-press`. |
| RM-031 | complete | RM-030 | Guarded AXPress and successor observations across windows. | `361fe1e`, `41082a2`, `61e76cb`. |
| RM-032 | complete | RM-030 | Allowlisted increment/decrement and action/selection metadata. | `8e49619`, `2fe8a04`; `rust-actions`. |
| RM-033 | complete | RM-030, RM-022 | Guarded value, UTF-16 selection and selected-text insertion. | `f286be6`, `ef102e9`, `1e4f83c`. |
| RM-034 | complete | RM-021 | Monotonic AX deadlines, cycle detection and early target stop. | `ffa6feb`; `rust-read-budget`. |
| RM-035 | complete | RM-020 | Protected targets, explicit/category app blocks and LS category fallback. | `5f4bf0a`, `2f38d40`, `91ac353`, `7cb9de9`. |
| RM-036 | complete | RM-030 | Per-app intervention tap, generation/quiet status and atomic recheck. | `c46ebcd`; 13-suite matrix. |
| RM-037 | complete | RM-015, RM-035, RM-036 | Consent routing, global/per-app operator state and enforcement. | `dbde737`; operator matrix. |
| RM-037A | complete | RM-015 | Shared task/session identity and app-owned Pause/Stop lifecycle. | `8ce9a14`; `rust-operator-state`. |
| RM-037B | complete | RM-037A, RM-035 | Operator and protection decisions before reads, captures and mutations. | `dbde737`; `2026-10-19T21-36-32-002Z`. |
| RM-038A | complete | RM-036, RM-037 | App-owned background self-activation guard with causal windows and user-switch preservation. | `rust-focus-guard`; full matrix `2026-10-19T21-57-52-491Z`. |
| RM-038B | complete | RM-037 | Persistent app-owned foreground mode, HID idle readback and fail-closed authorization. | `rust-foreground-policy`; full matrix `2026-10-19T22-11-46-270Z`. |
| RM-038C1 | complete | RM-038A, RM-038B | Explicitly authorized foreground key lease with target activation and previous-app restore. | Full matrix `2026-10-19T22-24-55-877Z`; final split `2026-10-19T22-33-30-176Z`. |
| RM-038C2 | complete | RM-038C1 | Lease policy/operator/intervention/cancellation/liveness checkpoints with cleanup on abnormal exit. | `rust-foreground-lease`; full matrix `2026-10-19T22-43-33-039Z`. |
| RM-038C3A | complete | RM-038C2 | Isolated window-server fallback and bounded repeated-activation loop protection. | `rust-focus-guard`; full matrix `2026-10-19T22-54-58-861Z`. |
| RM-038C3B | complete | RM-038C3A | Exact prior key-window capture/restoration across normal and abnormal full-screen leases. | `rust-key-window-lease`; full matrix `2026-10-19T23-26-03-748Z`. |
| RM-038C3 | complete | RM-038C3A, RM-038C3B | Prior key-window/Space restoration plus bounded window-server fallback and activation-loop protection. | `rust-focus-guard`, `rust-key-window-lease`; 22-suite matrix. |
| RM-038C | complete | RM-038C1, RM-038C2, RM-038C3 | Foreground leases, policy/liveness checkpoints, held-input cleanup and exact prior-window restoration. | `rust-foreground-lease`, `rust-key-window-lease`; 22-suite matrix. |
| RM-038 | complete | RM-038A, RM-038B, RM-038C | App-owned focus guard, persistent foreground policy, idle authorization, activation rollback and foreground leases. | Full matrix `2026-10-19T23-26-03-748Z`. |
| RM-040A | complete | RM-030, RM-036 | Observed background non-modifier key press. | `d3db197`; `rust-key`. |
| RM-040B | complete | RM-040B1, RM-040B2 | Modifier chords, held-key cleanup, deadlines, cancellation, disconnect and shutdown release. | `0c38a2e`, `ba45205`, `6ad6815`, `14f4b9d`. |
| RM-040B1 | complete | RM-040A | Modifier chords and held-key release on intervention/target exit. | `0c38a2e`; key matrices above. |
| RM-040B2 | complete | RM-015, RM-040B1 | Cancellation/deadline propagation and held-input release across transport failure. | `ba45205`, `6ad6815`, `14f4b9d`. |
| RM-040C | complete | RM-038, RM-040B | Bounded app-menu equivalents plus expanded background and foreground-session physical key routes. | `rust-key-routing`; full matrix `2026-10-20T00-09-57-114Z`. |
| RM-040D1 | complete | RM-039, RM-040B | Observation-pinned background AppKit insert/replace through Accessibility or whole-value routes, with post-consumption target revalidation, bounded exact readback, privacy-safe telemetry and no replay after uncertainty. | [Rust typed text](../features/rust-type-text.md); `099b239..d418370`; focused `2026-10-21T01-58-43-879Z`; 38/38 matrix `2026-10-21T02-28-24-864Z`. |
| RM-040D2 | complete | RM-040D1, RM-040C | Observation-pinned AppKit key/control/focus text and foreground leases; Chromium background-key refusal, same-observation value reuse, trusted foreground keys, bounded progress/privacy and no replay. | [D2 evidence](../features/rust-type-text-d2.md); `5ea830e`; VM `mcu-macos-27b`: focused 23/23 `2026-10-21T06-03-40-291Z`; touched Rust 13/14 + native/Chromium pass `06-07-47-445Z`, final D1 pass `06-25-45-031Z`; exact cold 38/39 `06-40-53-296Z` (pre-action ambiguous target), isolated read-budget pass `06-53-18-339Z` (21s); earlier isolated 2/2 `06-38-47-241Z`. |
| RM-041A | complete | RM-036 | Observed background click/move with PID/SkyLight/primer provenance, window-local routing and abnormal button release. | `rust-pointer-routing`, `rust-pointer-cleanup`; full matrix `2026-10-20T01-26-35-168Z`. |
| RM-041B | complete | RM-038, RM-041A | Policy-gated foreground session click/move with exact cursor, app, key-window and Space restoration. | `rust-pointer-foreground`; full matrix `2026-10-20T03-23-06-595Z`. |
| RM-041 | complete | RM-041A, RM-041B | Background and foreground click/move routing with PID/SkyLight provenance and guaranteed held-button cleanup. | Three pointer suites; 26-suite matrix `2026-10-20T03-23-06-595Z`. |
| RM-042A1 | complete | RM-041 | Calibrated four-way wheel transport with exact background routing, foreground cursor/app restoration and cancellation without replay. | `rust-scroll-routing`; 27-suite matrix `2026-10-20T05-03-46-176Z`. |
| RM-042A2 | complete | RM-042A1 | Settled requested-axis wheel effects and one revalidated AX-scrollbar repair for ignored/opposite delivery. | Post-split `rust-scroll-routing` `2026-10-20T05-58-47-773Z`; full matrix plus unrelated retry `05-44-54-757Z`, `05-51-34-272Z`. |
| RM-042A | complete | RM-042A1, RM-042A2 | Calibrated background/foreground wheel delivery with effect classification, bounded settlement and no-replay scrollbar fallback. | A2 gates above; earlier 27/27 matrix `2026-10-20T05-31-34-835Z`. |
| RM-042B1 | complete | RM-042A | Observed-window background drag paths with deterministic interpolation and last-delivered-point button-up cleanup. | `rust-drag-routing` `2026-10-20T06-29-17-028Z`; 28-suite matrix `06-22-25-560Z`. |
| RM-042B2 | complete | RM-042B1 | Policy-gated session drag with per-sample real-cursor fidelity and exact cursor/app/key-window/Space restoration. | `rust-drag-foreground` `2026-10-20T06-59-36-233Z`; 29-suite matrix/retry `07-02-33-723Z`, `07-09-43-321Z`. |
| RM-042B3 | complete | RM-042B2 | One retained/revalidated AX-slider endpoint repair only when mouse drag value remained unchanged. | `rust-drag-slider` `2026-10-20T07-21-43-560Z`; 30-suite matrix/retry `07-24-14-981Z`, `07-31-14-548Z`. |
| RM-042B | complete | RM-042B1, RM-042B2, RM-042B3 | Background/foreground multi-point drag with observed-window authority, guaranteed up cleanup and ignored-slider effect repair. | Three drag suites; gates above. |
| RM-042C1 | complete | RM-042A | Automatic SkyLight Chromium wheel delivery with four-way trusted DOM delta and scroll-position readback. | `rust-chromium-pointer` `2026-10-20T07-38-30-313Z`. |
| RM-042C2 | complete | RM-042B, RM-042C1 | Pre-consumption background Chromium drag refusal plus policy-gated foreground trusted DOM drag/cancellation/restoration. | `rust-chromium-pointer` `2026-10-20T07-54-31-380Z`; 31-suite matrix/retry `07-57-19-261Z`, `08-04-54-697Z`. |
| RM-042C | complete | RM-042C1, RM-042C2 | Chromium SkyLight wheel integration and honest foreground-only drag behavior with DOM readback. | Focused Chromium gate plus parent regression `2026-10-20T08-07-20-676Z`. |
| RM-042 | complete | RM-042A, RM-042B, RM-042C | Calibrated wheel and multi-point drag across AppKit and Chromium with route/effect evidence and no-replay cleanup. | 31 Rust suites plus native-actions/topology/chromium-input parent gate. |
| RM-024A | complete | RM-021 | Exact stable AX element IDs across fresh/successor reads, explicit parent graph links and bounded AXValue settable state. | `rust-observe`, `rust-values`, `rust-press` `2026-10-20T08-29-00-554Z`; matrix/retry `08-31-56-436Z`, `08-39-26-933Z`. |
| RM-024B1 | complete | RM-024A | Absolute-deadline AX read budget with one slow allowance, three measured timeout strikes and partial/empty unresponsive outcomes. | `rust-read-budget` `2026-10-20T09-06-45-626Z`; matrix/retry `08-56-42-621Z`, `09-04-32-705Z`. |
| RM-024B2 | complete | RM-024B1 | Once-per-process Chromium renderer accessibility activation with manual-first/enhanced fallback and bounded status. | Flag-free `rust-chromium-pointer` `2026-10-20T09-32-15-953Z`; matrix/retry `09-35-29-258Z`, `09-43-31-949Z`. |
| RM-024B | complete | RM-024B1, RM-024B2 | Adaptive AX read budgets, partial/empty unresponsive outcomes and flag-free Chromium/Electron renderer publication. | B1/B2 gates above. |
| RM-024C1 | complete | RM-024A, RM-024B | Production default-text/explicit-JSON presentation, `all`/`interactive` filtering, typed structured content, canonical element names and AX-owned CoreGraphics window metadata. | `rust-observe` `2026-10-20T10-06-36-618Z`; focus-race gate `10-48-06-997Z`; 31-suite matrix/retry `10-50-19-098Z`, `10-58-24-703Z`. |
| RM-024C2A | complete | RM-024C1, RM-037 | Explicit target-owned sheet/AX-modal blocker presentation from the bounded observation, with reachable button IDs and secure-value/focus guarantees. | `rust-blockers` `2026-10-20T11-26-01-692Z`; 32-suite matrix/retry `11-27-57-197Z`, `11-36-03-707Z`. |
| RM-024C2B1 | complete | RM-024C2A | CoreGraphics-only protected-process window context with exact owner/overlap relation, enforced user-only policy and non-content scan diagnostics. | `rust-blockers` `2026-10-20T12-30-35-034Z`; 32-suite matrix/retry `12-11-46-186Z`, `12-21-19-543Z`. |
| RM-024C2B2A | complete | RM-024C2B1 | One-second/four-pid overlapping foreign AX-modal context with bounded static text/buttons, secure/input omission and macOS-system-surface exclusion. | `rust-blockers` `2026-10-20T13-15-46-770Z`; matrix/retries `12-52-13-072Z`, `13-02-23-305Z`, `13-07-41-356Z`. |
| RM-024C2B2B1 | complete | RM-024C2B2A | Bounded System Settings protected-sheet context with identifier-first file-panel exclusion and non-content scan counts. | `rust-blockers` `2026-10-20T14-09-29-594Z`; matrix/retry `13-52-44-159Z`, `14-01-57-232Z`. |
| RM-024C2B2B2 | complete | RM-024C2B2B1 | Standalone read-only blocker tool for target, protected-target and system-only reports, with passive native reads and no observation authority. | Focused `2026-10-20T14-55-03-255Z`, exact source `15-13-14-759Z`; matrix/retry `14-58-12-805Z`, `15-07-38-535Z`. |
| RM-024C2B2B | complete | RM-024C2B2B1, RM-024C2B2B2 | System Settings/file-panel policy and standalone blocker report tool. | B1/B2 gates above. |
| RM-024C2B2 | complete | RM-024C2B2A, RM-024C2B2B | Bounded foreign modal, System Settings and standalone blocker contracts. | B2A/B2B gates above. |
| RM-024C2B | complete | RM-024C2B1, RM-024C2B2 | Protected, Settings and ordinary foreign blocker context plus a standalone read-only report. | Full blocker gates above. |
| RM-024C2C1 | complete | RM-024C2B | Per-session first/action window-id baselines with metadata-only new foreign-window context and persistent flagged state. | `rust-distractions` `2026-10-20T16-05-34-131Z`; split matrix evidence `15-35-01-898Z`, `15-54-46-065Z`, `15-57-37-971Z`. |
| RM-024C2C2A | complete | RM-024C2C1 | Existing-tree target-owned dialog system-lookalikes with bounded claims/buttons, nested-sheet/input/secure skips and Apple-owner exclusion. | `rust-lookalikes` `2026-10-20T16-18-08-735Z`; matrix/retries `16-20-40-005Z`, `16-30-08-753Z`, `16-41-18-368Z`. |
| RM-024C2C2B | complete | RM-024C2C2A | Existing-tree AXWebArea lookalikes with bottom-up bounded aggregation and smallest matched button-bearing container selection. | `rust-web-lookalikes` `2026-10-20T16-58-57-877Z`; matrix/retry `17-02-02-743Z`, `17-12-30-191Z`. |
| RM-024C2C2 | complete | RM-024C2C2A, RM-024C2C2B | Target-owned window and web-overlay system-lookalikes without extra AX reads or blocker authority. | A/B gates above. |
| RM-024C2C | complete | RM-024C2C1, RM-024C2C2 | Foreign-window baselines/persistence and bounded target-owned system-lookalikes. | C1/C2 gates above. |
| RM-024C2 | complete | RM-024C2A, RM-024C2B, RM-024C2C | Explicit bounded blocker/distraction context with protected-system, privacy and non-blocking guarantees. | All C2 gates above. |
| RM-024 | complete | RM-024A, RM-024B, RM-024C1, RM-024C2 | Production observation parity for stable identity/parents/settable state, adaptive reads, compact typed presentation, blockers and distractions. | 35-suite final matrix/retry `17-02-02-743Z`, `17-12-30-191Z`; component gates above. |
| RM-039A | complete | RM-024, RM-036 | Stable-ID effect diffs and adaptive AXPress successor settlement with a usable delayed-result authority. | `rust-press` `2026-10-20T18-15-11-743Z`; 35-suite matrix/retry `18-17-33-234Z`, `18-27-14-062Z`. |
| RM-039B | complete | RM-039A | Post-dispatch control/intervention/lease checkpoints and adaptive successors for observed key, click, scroll and drag without replayable authority after interruption. | `rust-action-settle` `2026-10-20T19-29-03-943Z`; 36-suite matrix/retry `19-35-26-661Z`, `19-47-19-748Z`. |
| RM-039C | complete | RM-039B | Hard-bounded successor AX reads, incomplete/cap no-authority semantics, quiet-confirmed changes, safe structural retries and a provenance-bound Rust action performance gate. | `rust-successor-faults` `2026-10-20T20-51-14-719Z`; focused split/retry `2026-10-21T00-06-54-546Z`, `00-16-59-248Z`; performance pair/gate `23-56-04-358Z`, `2026-10-21T00-01-00-702Z`. |
| RM-039 | complete | RM-039A, RM-039B, RM-039C | Stable-ID effects and controlled, hard-bounded action successors with conservative authority, no replay and repeatable latency evidence. | RM-039A/B/C gates above. |
| RM-070 | complete | RM-001 | Metadata-only JSONL telemetry and trace/span context. | `22c0c91`; Rust-suite telemetry assertions. |
| RM-040D3 | complete | RM-040D2 | Crash-safe app-domain substitution suspension, independent ownership, durable recovery, exact conditional restoration and privacy-safe uncertainty reporting. | [D3 contract](../../e2e/rust-type-text-d3.md); `0ac5ca7`–`4b0d424`; focused 26/26 `2026-10-21T07-22-56-912Z`; integrated D1-D3 gate `07-31-27-744Z`. |
| RM-040D | complete | RM-040D1, RM-040D2, RM-040D3 | Observation-pinned AppKit and Chromium typed-text routes, line/control/focus semantics, bounded exact readback and substitution restoration without diagnostic text leakage or replay after uncertainty. | D1/D2 ledger rows above; final D1-D3 VM artifact `2026-10-21T07-31-27-744Z`; final D3 HEAD `4b0d424`. |
| RM-025A | complete | RM-023, RM-035 | Exact Rust ScreenCaptureKit still-window capture with privacy exclusions, secure masking, geometry/alpha/off-display validation and caller-safe cancellation recovery. | [Rust capture](../features/rust-capture.md); `f21a897`–`fa67c46`; five-suite VM pass `2026-10-21T09-01-11-923Z`; exact-source focused pass `09-06-06-109Z`. |
