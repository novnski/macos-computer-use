# Native MCP progress, result links and tool annotations

The Rust server implements progress and cancellation in `crates/mcu-server/src/mcp_progress_transport.rs` and `production_handler.inc.rs`. Result resources and file delivery are implemented in `production_resources.rs` and `production_shape.rs`. `mcu-gateway` relays native session calls for reconnecting clients.

## Progress

A client requests progress with `_meta.progressToken`. The server reserves that token for the call on supported transports. A native batch reports the last step entered and its total step count. Other long calls report increasing elapsed seconds. A wait reports its timeout as its total. Notifications begin after the first second, slow after 30 seconds, and stop at the result or the 300-notification cap. An update describes work in progress. Action delivery and verification are reported by the tool result.

## Result links

- `MACOS_COMPUTER_USE_RESULT_LINK_CHARS` (default 60000; `0` disables; otherwise at least
  24000). Applies to native tool text results.
- A shortened block: the first ≤ 12,000 characters, ending at a line break, then
  `…[<shown> of <total> characters shown. The whole text is at <uri> (read it with your client's
  MCP resource reader); or narrow the request instead: filter "interactive", macos_find,
  windowId or a lower limit.]`, followed by
  `{"type": "resource_link", "uri": "macos-computer-use://results/<uuid>", "name": "<tool> result",
  "mimeType": "text/plain", "size": <bytes>}`.
- Gateway sessions: `{"resultFile": {"path", "bytes", "expiresInSeconds": 1800}}` instead of the
  link, in `<gateway dir>/images/<session>/result-….txt` (0600), removed with the session.
- `macos_record stop`: one `resource_link` per finished recording with its `file://` URL,
  `video/mp4` and size.

## Annotations

The default profile emits only hints that differ from the MCP defaults. The expanded native profile publishes the full definitions. [Profile budgets](tool-budget.md)

| Tool | readOnly | destructive | idempotent | openWorld | Why |
| --- | --- | --- | --- | --- | --- |
| `macos_observe`, `macos_find`, `macos_read_text`, `macos_screenshot`, `macos_zoom`, `macos_wait`, `macos_blockers`, `macos_layout`, `macos_list_apps`, `macos_notifications`, `macos_dock`, `macos_consent`, `macos_permissions`, `macos_feedback`, `macos_activity` | ✓ | | ✓ | | Reads only |
| `macos_click`, `macos_type_text`, `macos_press_key`, `macos_secondary_action`, `macos_drag`, `macos_menu`, `macos_menu_extras`, `macos_context_menu`, `macos_batch`, `macos_teach`, `macos_workflow`, `macos_shortcuts`, `macos_script` | | ✓ | | ✓ | Input that an app can turn into anything (send, delete, buy); teach steps, workflow replays, shortcuts and scripts run actions |
| `macos_set_value` | | ✓ | ✓ | ✓ | Same, but the same value twice is the same state |
| `macos_start_app`, `macos_activate_app`, `macos_select_text`, `macos_move` | | | ✓ | | Launch, focus, selection, hover: nothing lost, repeating changes nothing |
| `macos_scroll`, `macos_scroll_to` | | | | | A view moves; each call (or page) moves further |
| `macos_window` | | ✓ | | | `close` can discard a window; local only |
| `macos_quit_app` | | ✓ | ✓ | | Unsaved work can be lost; a second call finds nothing to quit |
| `macos_record` | | | | | Creates recording files |
| `turn_ended` | | | ✓ | | Server state only |
| gateway `session_close` | | ✓ | ✓ | | Releases session state and owned files |

## Historical verification (macOS 27.0.1, Apple M3 Max)

The following results were recorded with the October 2026 implementation and its then-supported JavaScript surface.

`bun e2e/protocol.ts`: 20 passed, 0 failed (`artifacts/protocol-2026-10-16T22-56-52-853Z`).

- Every tool's four hints match the table above (38 tools; 42 after the merges that added `macos_teach`, `macos_workflow`, `macos_shortcuts` and `macos_script`).
- A 1,110-element observation (`macos_observe {limit: 2000}` on `e2e/ProtocolFixture.swift`):

  | Client | Content before (links off) | Content after |
  | --- | --- | --- |
  | Claude Code (`claude-code`) | 135,390 B (~33,800 tokens) | 12,804 B (~3,200 tokens, −91 %) + link |
  | Codex (`codex-mcp-client`) | 135,390 B | 12,804 B, no structuredContent |
  | Gateway session | 135,390 B | 12,857 B + a 0600 result file |

  `structuredContent` stays 350,831 B for clients that keep it. `resources/read` returns the
  whole text, `resources/list` lists it, an unknown id fails plainly, the gateway file is removed
  when its session closes, and a 70,000-character `js` output gets no link (since round 2 the
  cell runtime cuts a cell's text at 24 KB with its own note; tool-loop.md, section 2e).
- OCR through `macos_observe {text: "ocr"}` took 1.27 s and sent one heartbeat
  (`macos_observe: running, 1 s`); the worker's "recognizing text" phase began after it, so the
  phase text itself is not verified. Batch step lines are (waits and batch suites).

Progress checks in the other suites, same build:

- `bun e2e/waits.ts` (`artifacts/waits-1792191613409`): 27 passed, 2 foreground skips; a 3.5 s wait sends 2–5 notifications, the
  first after ≥ 0.9 s, ≥ 0.8 s apart, increasing, `total` 10; a wait under a second sends none.
- `bun e2e/batch.ts` (`artifacts/batch-1792191659555`, 12 passed, 2 failed, 1 skipped): the new case passes (`total` 4, `step n of 4 (wait)` messages, increasing,
  ≥ 0.8 s apart). Two cancellation cases fail on this branch's base (834cf17): its
  `ConsentAwareWorker.request` drops the abort signal, so MCP cancellation never reaches the
  worker. integration/build-out fixed that after this branch started (bb7242a).
  After merging the newer trunk the same three cancellation cases (direct, queued, through the
  gateway) still fail, and they fail identically on a clean build of integration/build-out
  47b5765 (`bun e2e/batch.ts --only=cancel` from a detached trunk worktree, same lock slot), so
  they are a trunk regression, not this branch.
- `bun e2e/gateway.ts --native` (`artifacts/gateway-1792191715174`): passed; the outer client received 31 relayed notifications
  during the 42 s native wait (first at 1.2 s, `total` 55, increasing, ≤ 1/s then ≤ 1/5 s).

