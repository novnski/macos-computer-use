# Rust typed text

`RM-040D1` adds a separate observed typed-text route to the Rust engine and MCP server. It does not
change the existing `mcu_rust_insert_text` contract. The canonical task state and remaining work
are in the [Rust migration tracker](../RUST-MIGRATION-TASKS.md).

## D1 scope

`mcu_rust_type_text` requires one fresh Rust observation of the target app and acts on the focused
content element from that observation. Its input is:

- `observation_id`: canonical one-use UUID;
- `text`: non-empty, NUL-free and at most 100,000 UTF-16 units;
- `mode`: `insert` (default) or `replace`;
- `overwrite`: required to replace non-empty content;
- `text_route`: `auto` (default), `accessibility` or `value`;
- `expected_element_id`: optional pin that must still be the focused observed element.

D1 accepts printable background text in AppKit `AXTextField` and `AXTextArea` controls. Secure
fields, app/window-only focus, non-text controls, invalid UTF-16 ranges and unavailable explicit
routes refuse before input. Control characters are deliberately refused: Return/Tab, multiline
key semantics, foreground delivery and Chromium trusted text belong to `RM-040D2`. Substitution
suspension/recovery belongs to `RM-040D3`.

`auto` uses whole-value delivery for detected Chromium-family apps and Accessibility selected-text
insertion for AppKit. D1's VM gate covers AppKit only; the Chromium route is not considered complete
until D2 proves the trusted DOM and focus-settlement contract.

For D2 key delivery, a supplied `expected_element_id` selects only that exact observed row if it
is focused and not an application/window container. Without a pin, the selector prefers focused
text-editable roles over generic focused AX containers (which Chromium can report first). This
does not replace live identity, focus, window, secure-field or text readback checks before input.
At dispatch time, Chromium's concrete root-focused `AXGroup` may delegate focus only to an exact
focused editor in that group's live parent chain. Other concrete controls fail closed; Tab focus
settlement searches only that group before the same secure, editable and same-window checks.

Detected Chromium refuses every background key-text route before event construction or observation
consumption with `text_keys_require_foreground`. This includes explicit `keys` and `auto` when
Tab/Return requires key semantics. In the VM, PID-local synthetic focus delivered trusted
keydown/keyup to an internally active Chrome control, but `document.hasFocus` stayed false and
no input event or text edit occurred; it is not a valid typed-text delivery mechanism. Use
`foreground=lease` for physical keys, or `auto`/`value` for printable background text. Background
AppKit key delivery and foreground-lease key delivery keep their existing contracts.

Chromium classification checks the live PID through AppKit, then the PID-matched Workspace list
when that direct lookup transiently misses. If neither lookup is available, background key text
refuses with `text_route_unavailable` instead of assuming an AppKit route. A negative framework
scan must finish within its entry caps (512 Frameworks, 64 Versions, 512 Helpers); unreadable
entries, non-NotFound read errors or truncated scans make a marker-free result unknown and refuse
the same way. Scanning continues after a bad entry so a later renderer marker still proves
Chromium. A missing Frameworks directory, or absent Versions/Helpers under an otherwise readable
bundle, still proves no renderer marker at that location.

## One-use and failure contract

The engine reads and validates the focused element's identity, exact whole-value fingerprint and
UTF-16 selection before consuming the observation. After atomic consumption it validates all of
them again in a passive worker before any write. The caller enforces a 1.3-second deadline and the
shared four-worker late-read cap. A late worker owns no observation store, lease or write path; its
reply is discarded.

Only the caller can write. It reapplies a 3-second AX messaging timeout to the exact post-consume
element and checks cancellation, operator state and intervention immediately before and between
multi-step writes. Accessibility replacement first selects the whole value, verifies that
selection with a bounded passive read, then inserts once. The value route writes the computed whole
value once and then places the caret. There is no route fallback after consumption.

Exact value and caret readback runs in a passive worker with a 900 ms caller deadline. An AX call
that ignores its messaging timeout may outlive the response, but the worker cannot write or publish
successor authority and shares the same four-worker cap. Unconfirmed/no-op/late writes return
`typing.verified=false`, no effect, no successor observation, and require a fresh observation.
Transport loss and cancellation after flush are also outcome unknown. Nothing replays.

A target gone before dispatch is `application_not_found`. A target exiting after consumption or
inside the AX setter is `app_terminated` with outcome unknown. Post-consumption identity/value/range
drift is the static `type_text_outcome_unknown` code. The server preserves these safe codes and
adds observe/do-not-replay guidance without echoing engine messages.

## Result and privacy

The `typing` metadata carries only mode, selected route, `verified`, verification kind and, for
replacement, the previous UTF-16 length. It never contains submitted or previous text. Only an
exact verified edit may receive a settled successor observation; that ordinary observation can
include readable field values, including the newly typed text, under the existing observation
contract. Unverified MCP spans use telemetry outcome `unknown` and static label
`rust_type_text_unverified`.

The E2E keeps exact text, fixture state and trace under a mode-0700 private directory. Its public
result contains scenario names, refusal counts and SHA-256 digests. It scans trace, stderr,
substitution journals and the public artifact for submitted and rejected sentinel text.

## RM-040D3 server contract (complete)

`mcu_rust_type_text` adds optional `disable_substitutions: boolean` (default `false`). The MCP
server forwards it as the engine's `disableSubstitutions` IPC field. When true, the engine's
independent substitution owner journals and temporarily suspends only the target app's preference
domain. The owner restores exact prior key values after the edit or on worker death; a normal
server launch recovers abandoned journals. The connected app-owned engine launches a sibling
`mcu-substitution-guard` binary; the standalone server also accepts its private
`--substitution-guard` child mode before MCP startup. The owner takes a bounded JSON request on
a pipe; the guard protocol and journal carry no submitted text. There is no global-domain write.

The optional `substitutions` result reports `suspension` (`app_domain`,
`unavailable_no_bundle_id`, or `unavailable_sandboxed`), optional `domain`, `suspended` and
`alreadyOff` key-name lists, and `restoration` (`restored`, `restore_failed`, or `unconfirmed`).
`keys` records per-key `restored`, `preserved_user_change`, or `restore_failed`; `reason` is a
bounded status label. These are status metadata, not evidence that an existing control obeyed
the changed preferences. Only exact text readback sets `typing.verified=true`.

If the field differs after protected typing, the result has `typing.verified=false` and
`postReadError=substitutions_applied`. If restoration cannot be confirmed, it has
`postReadError=substitution_restore_unconfirmed`. Both return no successor observation or effect;
observe the app and preferences before deciding what happened, and never replay the edit. Guard
startup/journal failures before dispatch use fixed codes `substitution_guard_failed`,
`substitution_guard_timeout`, and `substitution_journal_failed`. The MCP server maps all engine
error and post-read codes to a fixed list before returning them, and telemetry uses only fixed
labels. Submitted text, prior preference values, journal paths, and guard messages do not enter
diagnostic fields.

The post-read allowlist preserves the D1 readback codes and D2 key-progress reasons
`secure_field`, `focus_unconfirmed`, `focus_not_moved`, `replace_selection_unconfirmed`, and
`control_effect_unconfirmed`, along with `foreground_restore_unconfirmed`. It also preserves
the shared successor-read diagnostics and fixed native permission, target, read-health, policy,
and cancellation codes. Any unrecognized engine post-read string becomes the fixed
`type_text_post_read_unconfirmed` code; no raw code or message is returned.

## Relaunch-safe target discovery

The dispatch-exit case exposed stale AppKit discovery in a long-lived headless server. Rust now
filters `NSRunningApplication` entries whose supplied object is terminated or whose PID is
confirmed missing with `kill(pid, 0)`/`ESRCH`; `EPERM` is not treated as dead. PID resolution
prefers the public direct lookup with a live workspace fallback. Query resolution unions exact
bundle lookup with workspace name/bundle candidates, filters and deduplicates by live PID, and
preserves ambiguity for multiple live matches. Action-time liveness checks remain authoritative
because a process can still exit after discovery.

During action-time checkpoints, a missing `NSRunningApplication` lookup by itself is not proof
that a target exited: AppKit can briefly omit a live PID during a long key sequence. For a
positive PID, only an explicit `isTerminated` entry or `kill(pid, 0)` returning `ESRCH` reports
termination; `EPERM` and a nil AppKit lookup leave the action to its other focus, intervention
and readback guards.

Case-variant bundle lookup while a workspace snapshot is stale is not yet certified; the exact
bundle path used by production observations and this gate is certified.

## VM evidence (2026-10-21)

Focused `rust-type-text` passed 15/15 scenarios in 32 seconds:

`~/Library/Caches/mcu-vm/mcu-macos-27/out/2026-10-21T01-58-43-879Z/summary.json`

The public artifact proves input bounds, UTF-16 caret insertion, stale replay refusal, guarded and
empty replacement, explicit value delivery, element pinning, focus/secure/control refusals,
pre-dispatch value/selection drift, post-consumption mutation, a seven-second AX getter behind the
1.3-second response bound, no-op recovery, bounded stalled readback, a seven-second late setter
applied exactly once, exit before request and exit inside dispatch. Privacy scans are clear.

The exact clean-boot Rust matrix then passed 38/38 suites on `mcu-macos-27b`, including all prior
insert/select/value routes, read budgets, intervention, successor faults, IPC/deadlines,
foreground restoration, pointer/drag/scroll and Chromium pointer routes:

`~/Library/Caches/mcu-vm/mcu-macos-27b/out/2026-10-21T02-28-24-864Z/summary.json`

The earlier touched matrix had one cumulative foreground-focus miss in `rust-protected-target`;
its isolated clean retry passed, and it passed again in canonical matrix order. An infrastructure
retry on `mcu-macos-27` was discarded after the SSD filled with redundant copied artifact history
and the Tart guest agent stopped answering. Nine RM040D run summaries/logs and their exact
RM040D artifacts were preserved while redundant copied histories were pruned; both test VMs were
stopped after the final gate.

## RM-040D3 VM evidence

The D3 VM suite is specified in [the substitution recovery contract](../../e2e/rust-type-text-d3.md).
It observes the real CoreFoundation global domain during suspension and restoration, and covers
reserved-domain, oversized-prior and hard-linked-lock refusals plus an unshipped adversarial owner
peer for buffered final output after exit, malformed setup and rollback uncertainty. The focused
26-scenario suite passed on `mcu-macos-27b` in 29 seconds:

`~/Library/Caches/mcu-vm/mcu-macos-27b/out/2026-10-21T07-22-56-912Z/summary.json`

The final integrated parent gate passed D1 in 29 seconds, D2 in 43 seconds and D3 in 27 seconds:

`~/Library/Caches/mcu-vm/mcu-macos-27b/out/2026-10-21T07-31-27-744Z/summary.json`

The exact empty-read/`try_wait` drain race is statically fixed and reviewed, but its deterministic
VM reproduction remains outstanding; the buffered-output case does not force that interleaving.

`RM-040D2` owns key/foreground delivery, one-line Return/Tab behavior, multiline semantics,
per-control focus settlement and Chromium trusted text. `RM-040D3` owns crash-safe app-domain
substitution suspension, independent restoration, journal recovery and the full substitution
privacy matrix. All three checkpoints pass; `RM-040D` is complete at final D3 HEAD `4b0d424`.
