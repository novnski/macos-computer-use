# Protocol polish: progress, result links, tool annotations

Code: `src/progress.ts`, `src/result-links.ts`, hooks in `src/server.ts`, `src/result-shape.ts`,
`src/native.ts`, `src/consent.ts`, `src/gateway.ts`, `native/Worker.swift`,
`native/Daemon.swift`, `native/Batch.swift`, `native/TextRecognition.swift`. E2E: progress checks
in `e2e/waits.ts`, `e2e/batch.ts` and `e2e/gateway.ts`; links and annotations in
`e2e/protocol.ts`.

## Failure modes, written before implementation

### Progress notifications

1. **The client did not ask.** Progress is sent only for a request whose `_meta.progressToken`
   is set, always with that token.
2. **Notification floods.** One reporter per call owns every notification for that call
   (heartbeat, worker steps, consent prompt), so sources cannot double the rate. Nothing is sent
   in the first second (short calls send nothing); then at most one per second for the first
   30 s and one per 5 s after that, at most 300 per call. A new phase or wait note (OCR,
   recording, consent; a handful per call) goes out at once, so it is never lost to the interval.
3. **Progress that goes backwards.** MCP requires a strictly increasing `progress`. A call with
   countable units (batch steps) reports units done, plus a fraction below one for the step that
   is running; every other call reports elapsed seconds. The reporter never sends a value at or
   below the previous one, and never above `total`.
4. **`total` that lies.** `total` is set only when it is known: the step count for a batch, the
   call's own time budget in seconds otherwise (`timeoutMs` for waits, the batch budget,
   `timeout_ms` for `js`, the OCR timeout, the native request budget). It is a bound, not a
   prediction: the call may finish early.
5. **Progress keeps a hung call alive.** Progress resets timeouts in the gateway and in clients
   that ask for it, so the heartbeat stops once a call has run past its budget plus 10 s, and
   the cap ends it after 300. A consent prompt extends the budget by its own bounded wait
   (the prompt itself times out).
6. **Progress after the result.** The reporter is closed before the handler returns; late
   worker lines are dropped. A failed `notify` (client gone) is ignored and never fails the call.
7. **Worker step lines confuse the native protocol.** The worker may send
   `{"id": n, "progress": {…}}` lines before its reply to request `n`; the server routes them to
   the call and never treats them as replies. A progress line for any other id is a protocol
   error, as an unexpected reply already is. Workers only send them for requests that set
   `progress: true`, so older servers never see them.
8. **Text in progress messages.** Messages name the tool, the step kind and timing; they never
   include typed text, values, window titles or other app strings.
9. **The gateway.** The proxy relays `progress`, `total` and `message` from the session's
   server to the outer client when the outer client passed a token; the inner client always
   asks, so every long gateway call keeps its sockets alive.

### Result links

10. **Payloads too large for the model.** A text block over the link threshold (default 60,000
    characters, `MACOS_COMPUTER_USE_RESULT_LINK_CHARS`, `0` turns links off) is replaced by its
    first 12,000 characters, a note with the full size and how to narrow the request
    (`filter: "interactive"`, `macos_find`, `windowId`, `limit`), and a `resource_link` to the
    whole text. `structuredContent` is never shortened.
11. **Links nobody can read.** Linked texts are served by this server under
    `macos-computer-use://results/{id}` (`resources/read`, listed in `resources/list`) for the
    life of the server process, at most 32 entries and 64 MiB, oldest first out, 30 minutes
    each. An expired id fails `resources/read` with a clear message; the agent asks again.
12. **The gateway does not proxy resources.** Gateway sessions get the whole text as a file
    (`resultFile {path, bytes, expiresInSeconds}`) in the same private per-session directory as
    gateway images, with the same 0600 mode, expiry and cleanup.
13. **Splitting a line or a UTF-16 pair.** The head is cut at the last newline before the
    limit, never inside a surrogate pair.
14. **Recordings.** `macos_record stop` results add a `resource_link` with the finished file's
    `file://` URL, MIME type and size. The file is not served through `resources/read` (it can
    be hundreds of MiB); the path is the way to open it.

### Tool annotations

15. **Wrong hints mislead clients that auto-approve read-only tools.** Every tool's
    `readOnlyHint`, `destructiveHint`, `idempotentHint` and `openWorldHint` is reviewed against
    what the tool can do in its most capable mode (a tool with read and write modes is not
    read-only). The E2E suite lists the tools and checks each hint against a table in the suite.

## Interfaces

### Progress

- Sent for any tool when the request has `_meta.progressToken`: `{progressToken, progress,
  total?, message}`. `message` is `"<tool>: <what is happening>, <seconds> s[ of at most <total> s]"`
  or, for a batch, `"macos_batch: step <n> of <total> (<kind>) running, <seconds> s"`.
- `total`: steps for `macos_batch`; seconds of budget for `macos_wait` (`timeoutMs`),
  `js` (`timeout_ms`, default 30 s) and `macos_read_text` (`timeoutMs` + 8 s); omitted otherwise.
- Timing: nothing in the first second, then ≤ 1 per second until 30 s, ≤ 1 per 5 s after,
  ≤ 300 per call, none after the call's budget + 10 s (+ an open consent prompt's wait). A
  changed phase or wait note is sent at once (after the first second).
- Worker lines: `{"id": n, "progress": {"done", "total", "kind"}}` before each batch step and
  after the last; `{"phase": "recognizing text" | "reading document structure"}` in OCR;
  `{"phase": "finalizing the recording"}` on `macos_record stop`. The server asks for them
  with `progress: true` only for `batch`, `read_text` and `record`.
- The gateway relays `progress`, `total` and `message` to the outer client.

### Result links

- `MACOS_COMPUTER_USE_RESULT_LINK_CHARS` (default 60000; `0` disables; otherwise at least
  24000). Applies to every direct tool's text blocks, never to `js` output (the cell's own,
  which the cell runtime caps at 24 KB with a note; docs/features/tool-loop.md, section 2e).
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

### Annotations

| Tool | readOnly | destructive | idempotent | openWorld | Why |
| --- | --- | --- | --- | --- | --- |
| `macos_observe`, `macos_find`, `macos_read_text`, `macos_screenshot`, `macos_zoom`, `macos_wait`, `macos_blockers`, `macos_layout`, `macos_list_apps`, `macos_notifications`, `macos_dock`, `macos_consent`, `macos_permissions`, `macos_feedback`, `macos_activity` | ✓ | | ✓ | | Reads only |
| `macos_click`, `macos_type_text`, `macos_press_key`, `macos_secondary_action`, `macos_drag`, `macos_menu`, `macos_menu_extras`, `macos_context_menu`, `macos_batch`, `macos_teach`, `macos_workflow`, `macos_shortcuts`, `macos_script`, `js` | | ✓ | | ✓ | Input that an app can turn into anything (send, delete, buy); teach steps, workflow replays, shortcuts and scripts run actions |
| `macos_set_value` | | ✓ | ✓ | ✓ | Same, but the same value twice is the same state |
| `macos_start_app`, `macos_activate_app`, `macos_select_text`, `macos_move` | | | ✓ | | Launch, focus, selection, hover: nothing lost, repeating changes nothing |
| `macos_scroll`, `macos_scroll_to` | | | | | A view moves; each call (or page) moves further |
| `macos_window` | | ✓ | | | `close` can discard a window; local only |
| `macos_quit_app` | | ✓ | ✓ | | Unsaved work can be lost; a second call finds nothing to quit |
| `macos_record`, `macos_agent_desk` | | | | | New files, windows moved to a private display |
| `js_reset`, `turn_ended` | | | ✓ | | Server state only |
| gateway `session_close` | | ✓ | ✓ | | Discards bindings; a second close finds nothing |

## Verification (macOS 27.0.1, Apple M3 Max)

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

