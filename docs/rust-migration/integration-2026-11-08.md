# Integration checkpoint, 2026-11-08

The ten work streams (W1–W10) delegated on 2026-11-07, plus the follow-up and coordinator fixes that
landed on `main`. The [task tracker](../RUST-MIGRATION-TASKS.md) holds the current state and the final
full-matrix result. The user was away and delegated every decision to the coordinator; each one is
listed below with its reason.

## Merged pull requests

| PR | Stream | Result |
| --- | --- | --- |
| #10 | Coordinator | Tracker for the 2026-11-07 integrated run; Xcode, `macos_move` and PR #1 decisions. |
| #11 | W2 | An idle engine releases the agent-desk lock. A just-shown window is read again before a move is refused. `pointer_on_agent_desk` is emitted. Crash recovery goes through a new session. `rust-operator-ui` 82/82, `activity` 65/65. |
| #12 | W9 | Blocker classification, the `blocked_by_modal` gate, honest permission reporting and structured-action results. `permissions` and `structured-actions` pass. |
| #13 | W7 | Every build prepares the upgrade inputs. `rust-distribution` answers the first-capture alert and leaves none behind. The PR #3 repair paths are covered. The "run it last" ordering rule is gone. |
| #14 | W4 | Fixed the PR #1 regression (a look read during user input was revoked). Per-session look replacement, modifier-only holds, the Chromium value focus proof, paste confirmation codes, and the clipboard bridge build. |
| #15 | W8 | Capture privacy, consent and continuous recording on macOS 27. Restored the recording state names that had silently skipped privacy pixel checks. |
| #16 | W9 | Ported blocker contracts: default and cancel buttons, remote views, Settings-like sheets, and the prompt-owner refusal. |
| #17 | W4 | Per-session intervention acknowledgement, and the documented lease report. |
| #18 | W9 | Blocker decision buttons are reported beyond a bounded observe. |
| #19 | W3 | Suite-private foreground policies verified through `macos_permissions`. `waits`, `workflows` and `teach` pass. |
| #20 | W6 | Browser suites, RM-053 gaps, redirects in frames and new tabs, and `retained-contracts` with 0 pending. |
| #21 | W6 | `history({from,to})` refuses non-numbers. `chromium-input` doc split. Per-app Stop scope documented. |
| #22 | W1 | Gateway, client identity and app name resolution. `coherence` phase 1. |
| #23 | W8 | Sheets captured by window ID (out-of-process content fails closed). Recordings finalize on graceful SIGTERM. |
| #24 | W2 | Automation prompt line in the operator panel. Status item shown while an agent waits. |
| #25 | W10 | JS cells from one connection run in request order. |
| #26 | W5 | Engine transport, pointer routing and engine startup. The daemon exits when its engine dies. Sheet coordinate and focus routing. |
| #27 | W10 | C4 Stop ordering and setter count proven. VM diagnostics decided. PR #1 publication cases reproduced, including a fixed dropped-witness gap. `vm rescue-artifacts`. Per-suite timeouts. |
| #28 | Coordinator (W1) | `lifecycle` starts its idle task with the Rust `browser_activity` contract. |
| #29 | W4 | Visual and coordinate authority follow the newest capture of a window. Fixed the `batch` regression from #14. |
| #30 | Coordinator | `mcu-js` `lib.rs` split under the file-size limit. |
| #31 | W7 (coordinator-completed) | Coherence slice 1: real AX observer, settle-and-retry, `validated_layout`, coherence block, `screenshotSkipped`, `windowChoice`. |
| #32 | W5 | A connected `mcu mcp` exits after engine loss and never touches a new engine. The engine host reads the live front process. |
| #33 | Coordinator | The OCR source audit covers the file #31 moved. |
| #34 | Coordinator | `rust-operator-ui`'s Stop chord releases its modifiers. `rust-distractions` acts on its launch sheet. `rust-retained-contracts` expects the documented `file_not_found`. |

## Decisions

- **Xcode task `3c1ab04a`: excluded for good.** Restoring it costs 12 GB and a new benchmark baseline, for one task.
- **`macos_move` text: kept until RM-080.** A lease already switches Space first. The text only understates what is allowed, and it must match the frozen legacy receipt.
- **PR #1 force-quit assertion and revoke-only fence: accepted.** W10's reproductions found one gap (a dropped witness), which is fixed.
- **Window-move checks stay strict.** No real-hardware comparison was possible, so "no user window moved" remains failing in `agent-desk`, `agent-desk-crash` and `rust-desktop-surfaces`.
- **Foreground policy.** Suites write a private policy for their own engine and prove it through `macos_permissions`. The shipped default (`never`) is unchanged.
- **Engine loss.** The worker daemon (#26) and a connected `mcu mcp` (#32) exit after their engine dies. They never relaunch or re-register, because sessions are never moved to another engine.
- **Intervention.** Per-session acknowledgement: `macos_activate_app` refuses until the session observes again.
- **Lease report.** Port the documented report. Keep one busy-user code (`user_interaction_active`), and assert codes, not wording.
- **Recording.** Finalize on graceful SIGTERM within a bounded deadline. SIGKILL and crashes keep the partial-removal contract.
- **Look authority.** AX element targets are per session (#14), revalidated by identity at dispatch. Visual and coordinate authority (OCR text, capture IDs, points) follows the newest capture of a window across sessions (#29).
- **Blockers.** Decision buttons are reported beyond a bounded observe.
- **Per-app Stop.** It blocks every session's later use of that app, because the user's intent is about the app.
- **`history({from,to})`.** A non-number is refused, not silently ignored.
- **JS cell order.** Cells from one connection run in request order. Different connections are not serialized.
- **`lifecycle` busy check.** A valid conflicting action (a Shift hold) is used, because invalid input is refused before the action lock.
- **`universal`.** Stays blocked by the macOS 27 scope decision.
- **`macos_activate_app` should bring the app's windows forward**, as `NSWorkspace.openApplication` did. The implementation is open (see the tracker).
- **Redaction source.** A paired capture reports `scan` with `complete: true`.

## Incidents and coordination

- **Killed session, 2026-11-07 13:00.** The `t10` session was killed before export, and its pending artifact marker refused every later session until a manual rescue. W10 added `bun run vm rescue-artifacts 27` (proven on a real stuck session on 2026-11-08) and per-suite timeouts. The kill was `marks-electron` never exiting after its failure; W2 fixed that.
- **VM starvation.** With ten threads polling one VM lease, W2 waited about 4 h. A coordinator-managed FIFO ticket queue at `~/Library/Caches/mcu-vm/queue/` replaced the free-for-all.
- **Background-limit kill.** A thread's wait loop hit the tool's 2 h background limit and killed its own VM run. Queue waits and runs now run as separate or detached tasks.
- **Modifier leak.** Once `rust-operator-ui` passed (#11), its Stop chord left Control, Option and Command set system-wide for every later suite in a full run. Fixed in #34, which also added an assertion against it.
- **Sessions that ended mid-work.** W1's and W7's sessions ended before hand-off. The coordinator finished `lifecycle` (#28) and the coherence slice (#31).
