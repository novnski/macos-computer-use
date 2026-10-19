# Perception budget: screenshot size, zoom, compact observations, tool profiles

An agent pays for every screenshot pixel, every observation character and every tool schema
before it acts. This feature bounds all three without weakening the paired-read contract:

- Screenshots are downscaled to a client-safe size by default and can be requested as JPEG.
- `macos_zoom` returns part of the last screenshot at full pixel density without capturing again.
- `macos_observe` returns a compact text tree by default, can show only interactive elements,
  and `macos_find` searches a fresh observation for matching elements.
- `MACOS_COMPUTER_USE_TOOL_PROFILE` publishes a smaller tool set, and the longest tool
  descriptions are shorter.

## Failure modes (written before implementation)

### Screenshot size and format

1. **Default image too large for the client.** The Claude API refuses images over its long-edge
   limit and downscales anything above its pixel budget. Default to at most 1568 px on the long
   edge and 1.15 megapixels, which every current Claude model accepts unchanged. Round down so
   both limits hold exactly, never by a pixel over.
2. **Invalid options** (`scale` outside 0.1–1, non-integer or out-of-range `maxLongEdge` or
   `maxPixels`, unknown `format`, `quality` outside 1–100). Refuse with `invalid_input` before
   any capture. The native worker validates too, because `cua` calls reach it without zod.
3. **Tiny or degenerate windows.** Never upscale (the scale factor is at most 1) and never
   produce a zero-pixel side (at least 1 px).
4. **Extreme aspect ratios** (a 4000 × 20 px strip). The long-edge limit wins; the short side
   keeps at least 1 px.
5. **Scaled pixels mistaken for screen points or full-density pixels.** Every image reports the
   returned `pixelWidth`/`pixelHeight`, the window `bounds` in screen points, the
   `sourcePixelWidth`/`sourcePixelHeight` it was scaled from and `pixelsPerPoint`. `cua` maps
   coordinates through the returned size, so its existing `imageSpace` checks (window moved,
   resized, state changed) apply unchanged.
6. **`cua` text reads and screenshots in different pixel spaces.** `readText()` reports bounds
   in the same scaled space as the app's last screenshot options, so an agent never switches
   scale silently between `getScreenshot()` and `readText()`.
7. **Transparent window corners.** JPEG has no alpha, and scaled PNGs drop it to compress
   better: composite onto white before encoding instead of leaving black corners.
8. **Lossy JPEG hides small text.** PNG stays the default; `macos_zoom` is the route to detail.
9. **OCR accuracy drops with downscaling.** OCR always runs on the full-density capture, never
   on the encoded output, whatever image options the caller chose.
10. **Encoding fails.** Fail with `capture_encode_failed`; a paired observation is discarded
    like any other failed paired read, so no observation without its image survives.
11. **Output still above 16 MiB** (a huge `maxLongEdge` with PNG). `image_too_large`, as before.
12. **A recording of the window is running.** The frame comes from the recording, as before,
    and goes through the same scaling and encoding.
13. **Validation order.** Scaling happens after the before/after AX validation, so the paired
    read still proves the image and the tree describe the same state.

### Zoom

14. **Nothing captured yet** in this session (or the session ended, or the user pressed Stop).
    Refuse with `no_capture`. Never capture implicitly: that would be a different image.
15. **Region invalid.** Non-finite, empty, or not intersecting the capture: `invalid_region`.
    A region partly outside is clipped, and the clipped region is reported.
16. **Ambiguous region.** Exactly one of `region` (screen points) and `imageRegion` (pixels of
    the last returned image) is required; both or neither is `invalid_input`.
17. **Wrong window.** If `windowId` is given and the last capture shows another window, refuse
    with `capture_mismatch` instead of returning someone else's pixels.
18. **Stale pixels.** The zoom shows the stored frame. The result carries `capturedAt`, `ageMs`
    and `actedSince` (an action was dispatched in this session after the capture), so the
    agent knows to capture again before relying on it.
19. **Zoom pixels used as click coordinates.** Zooming does not change any coordinate space:
    direct tools keep screen points and `cua` keeps the last screenshot's pixels. The result
    reports the region in both.
20. **Large zoom regions.** The same size budget applies, so a whole-window zoom is downscaled
    to fit; `pixelsPerPoint` says how dense the result is.
21. **Memory and privacy.** Only the last image-returning capture of a session is retained.
    `turn_ended`, the session ending and the user's Stop release it. Text reads (OCR) do not
    replace it, because they return no image whose pixel space a zoom could refer to.
22. **Session isolation.** One worker session per connection: a session can only zoom its own
    capture, also through the daemon and the gateway.

### Compact observations

23. **Ids from a compact or filtered view must still be valid targets.** Formatting and
    filtering are presentation only; the native observation keeps every target it read.
24. **The compact form drops information agents need.** Text lines keep the element id, role,
    title, description, value, actions, rounded bounds in screen points, and `disabled`,
    `focused` and `secure` flags. Default-valued fields are omitted, not lost.
25. **Values break the line format** (newlines, quotes). Strings are JSON-quoted. Values longer
    than 500 characters are cut with an explicit `…(+N chars)` marker; `format: "json"` and
    `structuredContent` carry the full value.
26. **Programmatic clients depend on the full JSON.** Only `content` (what models read) becomes
    compact. `structuredContent` keeps the full contract that clients and E2E suites parse.
27. **Clients that forward `structuredContent` to the model** gain nothing from the text form.
    Measure and document both sizes rather than assume.
28. **The interactive filter hides context** (a label beside a field). Windows and sheets stay
    as anchors, and controls keep their own title and description; use `filter: "all"` when
    surrounding labels matter.
29. **Truncation and intervention status lost in text.** The text form ends with explicit
    lines for a truncated tree, an unavailable input monitor and external input that requires
    a re-read, as `cua.getAXState()` already does.
30. **Secure values.** Already redacted by the worker; the compact form cannot reveal more.

### Element search (`macos_find`)

31. **No criteria.** At least one of `role`, `title`, `value`, `text` is required:
    `invalid_input`.
32. **No matches** is a result, not an error: `matches: []`, `total: 0`, plus the fresh
    `observationId`.
33. **Too many matches.** Return at most `limit` (default 20, max 200) and report `total`.
34. **The searched tree was truncated** (node budget or time). Report `truncated: true` so
    "not found" is not read as "absent".
35. **Role spelling.** `button`, `Button` and `AXButton` all match `AXButton`; text matching is
    a case-insensitive substring.
36. **Secure fields.** Their value is `[REDACTED]` before matching, so a search cannot probe a
    secret character by character.
37. **Freshness.** The search makes a new observation; its ids follow the usual rules (one
    mutation, 60 seconds, replaced by the next observation of that app).
38. **One wide container uses up the limit.** LibreOffice Calc lists every visible cell of a
    sheet (about 600 `AXTextField`s titled A1, B1, …) under one `AXTable`; a depth-first read
    spent the whole limit there, and neither `macos_observe` nor `macos_find` reached the
    status bar after it (OSWorld 1334ca3e). A container with more than 150 children is read to
    its first 150, the rest of the tree follows, and its other children are read last while
    the limit allows; rows are returned in tree order, so the text form stays indented under
    the right parent. A tree with no such container reads exactly as before.

### Tool profiles and descriptions

38. **Unknown profile.** The server refuses to start and says which values are valid; it never
    falls back to `full` silently.
39. **A hidden tool is called.** The MCP SDK answers with its normal unknown-tool error.
40. **Lifecycle hooks.** `turn_ended` is published in every profile.
41. **`js-only` loses capabilities.** It publishes `js`, `js_reset` and `turn_ended`; the `cua`
    API reaches everything the direct tools do.
42. **Gateway.** The gateway daemon starts servers with its own environment, so the profile is
    the one in effect when the gateway started.
43. **Shorter descriptions lose safety guidance.** Keep "dispatched, not verified", "never
    replay after errors", the foreground policy and the secure-field rules in the shortened
    text.

### Result form (written before the `MACOS_COMPUTER_USE_STRUCTURED_CONTENT` switch)

44. **Clients forward different parts of a result.** Claude Code builds the model's input from
    `content`; Codex sends only the serialized `structuredContent` when it is present and
    drops `content`, images included; Executor hands the whole result to the agent's script.
    A pointer-only text block would leave Claude Code's model with nothing, and dropping
    `structuredContent` by default would break programmatic clients. Keep both by default and
    offer `off` for clients that need one form.
45. **`off` with a declared output schema.** The SDK rejects a result without
    `structuredContent` when the tool declares `outputSchema`, so `off` removes the schema at
    registration, not only the field from results.
46. **Errors in `off` mode.** The text block already carries the JSON error with its code;
    nothing else is needed, and nothing may be dropped from it.
47. **Compact text in `off` mode.** `macos_observe` and `macos_find` then carry only their text
    form; a client that needs fields asks for `format: "json"`.
48. **Unknown value.** The server refuses to start, as for the tool profile.

### Shape by client and image files (written before `auto` and `MACOS_COMPUTER_USE_IMAGE_OUTPUT`)

49. **An env var alone leaves Codex blind to images by default.** Choose the shape from the
    `clientInfo.name` of the MCP `initialize` request: `codex-mcp-client` (Codex,
    `codex-rs/codex-mcp/src/rmcp_client.rs`) gets no output schemas and no `structuredContent`;
    `claude-code` and every other client keep both. `on` and `off` override `auto`.
50. **Output schemas are listed before the server knows the client?** `tools/list` follows
    `initialize`; the decision is applied when the client confirms initialization, by clearing
    the registered tools' output schemas. A client that lists tools before confirming still sees
    schemas, so `structuredContent` is dropped only for tools whose schema is gone; results then
    never fail the SDK's output validation.
51. **Name drift.** Another Codex build or a wrapper may send a different name; the env var
    overrides, and the decision is reported nowhere the model has to read.
52. **Executor gets images as base64 text.** A script that returns the whole result turns a
    screenshot into ~65k text tokens. Through this repository's gateway (inner client
    `macos-computer-use-gateway`) images are saved as files and the result carries the path,
    MIME type, byte size and pixel size instead. Clients that render images (Claude Code, Codex
    with structuredContent off) keep inline images.
53. **The gateway hides the outer client.** The gateway names each session's client
    `<outer client> via macos-computer-use-gateway`, so the outer client decides: Codex behind
    it is single-form, and images become files unless the outer client renders them (Claude
    Code, Codex). An unknown outer client (Executor's) keeps both forms and gets files. Setting
    either variable in the gateway's environment overrides it.
54. **Image files leak or pile up.** Files live in a per-session directory under the gateway
    directory (mode 0700, files 0600, created exclusively). They are removed when the session's
    server exits, files older than 30 minutes are removed on each write, and directories of
    sessions that died without cleanup are removed once they are 30 minutes old.
55. **A file cannot be written** (disk full, permissions). Return the image inline with a note
    rather than lose it or fail an action that already happened.
56. **A path outlives its file.** The result states `expiresInSeconds`; a later read fails
    plainly and the agent captures again.
57. **Unknown values** of either variable stop the server.

### Lean default profile and the tool budget (written before making `core` the default)

58. **The catalog grows with every feature.** After the wave-1 and wave-2 merges `tools/list` was
    40 tools and 151 KB (~37.8k tokens), and a three-click agent task cost twice as much. The
    default profile becomes `core`: the tools an agent needs on every task, with everything
    else reachable through `js` (the `cua` API) or `MACOS_COMPUTER_USE_TOOL_PROFILE=full`.
59. **A tool missing from the default is called.** The SDK answers with its unknown-tool error;
    the `core` description of `js` says that `cua` reaches every other capability, and
    `full` restores the whole catalog.
60. **Suites and scripts that exercise every tool break.** The shared test harness
    (`e2e/test-worker.ts`) sets `full` unless a profile is given, so suites keep their coverage,
    and benchmarks or agent smoke runs measure the default by passing `core` explicitly.
61. **A shared fragment silently multiplies.** The `expect` option embedded the whole
    `macos_wait` condition union in every action tool and six times in `macos_batch`. Shared
    fragments are written once and kept small; `expect.wait` is typed by its `kind` and checked
    in full by the worker, which refuses an invalid condition with `invalid_expectation` before
    anything is sent.
62. **Shorter text loses safety guidance.** Keep "dispatched, not verified", "never replay",
    the foreground policy and secure-field rules; the budget check does not judge wording, the
    E2E description checks do.
63. **The budget regresses unnoticed.** `bun run check` runs `scripts/check-tool-budget.ts`: it
    starts the server from source, lists tools for every profile, and fails when a profile or a
    single tool exceeds its cap, printing the largest tools. It never starts the native worker,
    so it needs no lock and no permissions.
64. **The check measures something clients do not see.** It counts the whole `tools/list` JSON
    (what eval-bench reports) and, separately, the model-facing part (name, description, input
    schema); the caps apply to the wire size, which is the larger.

### Measurement

65. **Numbers without a baseline.** The E2E suite measures the same steps against an optional
    baseline build and against the current build, and records content bytes,
    `structuredContent` bytes, image bytes, image pixels, estimated tokens and wall time per call.

## Returned images

`macos_screenshot`, `macos_zoom` and the `cua` methods `getScreenshot()`,
`getAXStateAndScreenshot()` and `zoom()` take these options (flat); `macos_observe` takes
them as `image` next to `includeScreenshot`:

| Option | Default | Meaning |
| --- | --- | --- |
| `maxLongEdge` | 1568 | Longest side in pixels (64–8192) |
| `maxPixels` | 1150000 | Width × height limit (4096–40000000) |
| `scale` | 1 | Extra factor after both limits (0.1–1) |
| `format` | `png` | `png` or `jpeg` |
| `quality` | 80 | JPEG quality (1–100) |

The size is `floor(source × min(1, maxLongEdge / longEdge, √(maxPixels / area)) × scale)`
per side, at least 1 px and never larger than the capture. The defaults are what every
current Claude model accepts without resizing; 2026 models accept `maxLongEdge: 2576` with
`maxPixels: 3750000`. Scaled images and JPEGs are opaque (window corners on white); PNG is
lossless and stays the default because small UI text survives it. PNGs are written without
per-row filters: on fixture captures that encoded about three times faster than ImageIO's
adaptive default (8 ms against 25 ms for 1078×1066 px) and came out ~7 % smaller.

Every image reports `pixelWidth`/`pixelHeight` (what was returned), `sourcePixelWidth` /
`sourcePixelHeight` (the capture), `bounds` (the window in screen points), `pixelsPerPoint`,
`capturedAt` and `captureId`. A pixel maps to screen points as
`x = bounds.x + px / pixelsPerPoint`, `y = bounds.y + py / pixelsPerPoint`, which is the space
of `macos_click`, `macos_scroll` and `macos_drag` coordinates. `cua` maps its `[x, y]`
arguments through the last image's returned size, and `readText()` reports bounds in the
same scaled space, so `cua` coordinates always mean "pixels of the image I last saw".

OCR (`macos_read_text`, `text: "ocr"`, `readText()`) always reads the full-density capture,
whatever the image options.

## Zoom

`macos_zoom` crops the last image this session returned (`macos_screenshot`, or
`macos_observe` with `includeScreenshot`) from the full-density capture the worker kept, and
returns it at up to full density under the same size limits. It never captures. Give the
region as `region` (screen points) or `imageRegion` (pixels of that last image); the result
repeats the clipped region in both spaces plus `sourceRegion` (capture pixels).

The result says how old the pixels are: `capturedAt`, `ageMs`, and `actedSince`, which is
true once this session dispatched an input or window action after the capture. Zooming
changes no coordinate space: clicks still use screen points (direct tools) or the last
screenshot's pixels (`cua`). `turn_ended`, the session ending and the user's Stop release the
kept capture; text reads never replace it.

```js
const shot = await app.getScreenshot();            // 1568 px at most
const detail = await app.zoom([400, 120, 160, 40]); // that area at Retina density
```

## Observations

`macos_observe` returns the same observation as before; only the `content` block the model
reads changes. `structuredContent` keeps the full JSON for programmatic clients.

- `format: "text"` (default): one line per element, indented by depth.

  ```
  macOS Computer Use Fixture (dev.novnski.macos-computer-use.fixture, pid 40969) observationId=E349F5F0-…: one action within 60 s
  window 48645 "macOS Computer Use MCP E2E" @140,325 680x672
  [0] AXApplication "macOS Computer Use Fixture"
    [1] AXWindow "macOS Computer Use MCP E2E" actions=AXRaise @140,325 680x672
      [3] AXButton "Increment" actions=AXPress @163,436 132x34
      [4] AXStaticText value="Clicks: 2" @321,441 248x27 selection=0+0
      [5] AXTextField desc="Fixture text" value="initial value" actions=AXShowMenu,AXConfirm @163,494 602x34 focused selection=0+13
      [6] AXTextField desc="Fixture secret" value="[REDACTED]" actions=AXShowMenu,AXConfirm @163,538 602x30 secure
  ```

  Strings are JSON-quoted; values over 500 characters end with `…(+N chars)`. Flags appear only
  when they differ from the default: `disabled`, `focused`, `secure`, `selection=loc+len`.
- `format: "json"`: the JSON form without default-valued fields (`depth`, empty strings,
  empty `actions`, `enabled: true`, `focused: false`, `secure: false`); `parent` keeps the
  structure.
- `filter: "interactive"`: buttons, fields, menus, rows, links and other controls, anything
  with a press-like action or focus, plus windows and sheets as anchors. Applies to
  `structuredContent` too; ids stay valid because the worker's observation is unchanged.

`macos_wait` returns its fresh observation the same way (`format: "text" | "json"`): the
wait's own fields as one JSON line, then the observation as a text tree. Its
`structuredContent` is unchanged.

A container with more than 150 children (a sheet's cells, a long list) is read to its first 150
children before the rest of the window; its other children come last while the limit allows,
and rows are returned in tree order (failure mode 38).

`macos_find` makes a fresh observation (up to 2000 elements, depth 30) and returns only
matches: `role` (exact, `AX` prefix and case optional), `title`, `value` and `text` (title,
value or description) as case-insensitive substrings, optionally `interactive`. It returns
`total`, `searched`, `truncated` and up to `limit` matches with the window or sheet they
are in, plus the new `observationId` for the next action.

## Tool profiles and the tool budget

`MACOS_COMPUTER_USE_TOOL_PROFILE` is read at server start:

| Profile | Tools | `tools/list` |
| --- | --- | --- |
| `core` (default) | `js`, `js_reset`, `turn_ended`, `macos_list_apps`, `macos_start_app`, `macos_observe`, `macos_find`, `macos_screenshot`, `macos_zoom`, `macos_click`, `macos_type_text`, `macos_press_key`, `macos_scroll`, `macos_drag`, `macos_menu`, `macos_wait`, `macos_batch` | 17 tools, 43.1 KB (~10.8k tokens) |
| `full` | every tool | 42 tools, 94.7 KB |
| `js-only` | `js`, `js_reset`, `turn_ended` | 1.8 KB |

Everything outside `core` stays reachable through `js` (the `cua` API), whose description says
so, or through `full`. `macos_set_value` is left out because `macos_type_text` covers it
(`mode: "replace"`, `textRoute: "value"`). The E2E harness (`e2e/test-worker.ts`) selects `full`
unless a run names a profile, so suites keep exercising every tool; benchmarks and agent smoke
runs pass `core` to measure what agents get. The gateway starts servers with its own
environment, so set the profile where the gateway starts.

Shared schema fragments are written once and kept small, because every action tool repeats
them. `expect` (on every action tool and every `macos_batch` step) is published as an object
documented in one sentence; the worker checks it in full and refuses a bad one with
`invalid_expectation` before anything is sent (native/Expectations.swift), so the detailed zod
form, which embedded the whole `macos_wait` condition union (~3.9 KB per copy), is gone. The same
applies to `macos_observe`'s `ocr` (parsed by the handler) and `image` options (checked by the
worker) and to `macos_wait`'s `focusChanged.match`. Lease, settle, summary, focused-target,
typing and drag-path descriptions are shorter, and every `observationId` is checked by length
instead of a 250-character UUID pattern.

`bun run check` runs `scripts/check-tool-budget.ts`, which starts the server from source for
every profile (about a second, no native worker), lists its tools, and fails when the default
or `core` exceeds 45,000 bytes of `tools/list` JSON, `full` 95,000 or `js-only` 2,500, when any
tool exceeds 4,000 bytes (named caps: `macos_batch` 7,000, `macos_teach` 6,500, `macos_wait`
5,000), or when a profile publishes other tools than it declares. `--report` lists every tool.

Measured on 2026-10-17 with `bun e2e/bench.ts --repeat 5` (suites' `full` profile,
`artifacts/bench-tool-budget-2026-10-16T23-17-04Z`) compared with eval-bench's run on the
integration tree (`bench-eval-bench-on-integration-2026-10-16T22-39-01-103Z`): `tools/list`
151,156 → 87,330 bytes (−42 %, ~37.8k → ~21.8k tokens); with `--env MACOS_COMPUTER_USE_TOOL_PROFILE=core`
41,280 bytes (~10.3k tokens). Action replies are 20–41 % smaller (batch-effects' compact
effects, merged here). `eval/agent-smoke.ts --cli claude,codex` with the default profile
(`artifacts/agent-smoke-2026-10-16T23-47-55-638Z`): Claude passed the three-click task for
$0.3265 (integration tree: $0.5874; cached input 362,727 → 194,251 tokens); Codex passed with
303,583 input tokens (integration tree: 277,314; one run each, so the difference may be
noise).

| `tools/list` | Before (main 7f4529b) | Integration ac728f0+ | This branch |
| --- | --- | --- | --- |
| default | 30 tools, 58.4 KB | 40 tools, 151.1 KB | `core`: 17 tools, 42.9 KB |
| `full` | — | 40 tools, 151.1 KB | 40 tools, 88.1 KB |
| largest tool | `macos_wait` 5.2 KB | `macos_batch` 30.0 KB | `macos_batch` 6.2 KB |

## Per-call overhead and the data notice (2026-10-17)

The registration wrappers (result shaping, tool profile, consent context and data labels,
progress) add about 7 µs per call: an in-process loop over a stub tool returning a 7 KB
observation took 38.3 µs bare and 45.3 µs wrapped. They do not explain the slower observations
the trunk speed gate measured (41 → 59 ms); that time is native. Each gated request evaluated
consent twice (the gate and `authorize()` before dispatch), and each evaluation classified the
app (its Info.plist, the browser extension) before returning `client_approved` for the
default rules-off case; classification now runs only when app rules are on, and with rules
off the gate only notes the client and passes, leaving the one app resolution to `authorize()`
right before dispatch (which still refuses the worker's own windows). The gate's main-thread hop
and the new observation fields (`axQuality`, web accessibility status, capture privacy check)
remain; `axQuality` no longer repeats its fixed sentence for rich trees.

`e2e/bench.ts` measures `tools/list` from a server started the way a client's configuration
starts it (the SDK's safe environment plus `--env`), not with the E2E harness's suite-only
`full` profile, and it takes the Codex view from a probe connected as `codex-mcp-client`: when
that catalog carries no output schemas, Codex is served `content` (text and images), so its
tokens are the content view rather than this bench client's `structuredContent`.

The untrusted-data notice is one sentence (152 characters instead of 226), sent in the server's
MCP `instructions` and on each session's first result with app strings. It explains the fixed
marker `[untrusted data]` that every later result or `js` cell with app strings carries instead
of the sentence, so each one is still marked:

| Estimated tokens | Before | After |
| --- | --- | --- |
| One app result, Claude Code (compact text line) | 62 | 44 on the first result, then 5 |
| One app result, structuredContent (Codex-style) | 61 | 42 on the first, then 8 |
| A `js` cell that read apps, after the first | ~69 | 4 |
| A `js` cell that read nothing | 0 | 0 |
| Ten app results, Claude Code / whole-result Executor script | 620 / 1,230 | 89 / 203, plus 55 once in the instructions |

## What each client hands the model

Every tool that declares an output schema returns the same result twice: a text block and
`structuredContent`. Which copy reaches the model depends on the client (checked 2026-10-16):

| Client | Model receives | Source |
| --- | --- | --- |
| Claude Code 2.1.301 | `content` (text and images); `structuredContent` is kept as transcript metadata and dropped above a size limit | installed binary: the MCP call returns `{data: content, mcpMeta: {structuredContent}}` |
| Codex 0.162 | only `JSON.stringify(structuredContent)` when present; `content`, images included, is dropped | `openai/codex` `codex-rs/protocol/src/models.rs`, `CallToolResult::as_function_call_output_payload` |
| Executor | whatever the agent's script returns or emits; the whole result if it returns `data` | Executor `execute` guide: `data` is the upstream payload |

So a short pointer in the text block would leave Claude Code's model with nothing, while under
Codex the compact text form and the image of `macos_observe({includeScreenshot})` would never
reach the model, and an Executor script that returns the whole result turns every inline image
into base64 text (~65k tokens for one screenshot).

The server therefore shapes results by the `clientInfo.name` of the MCP `initialize` request:

| Client (`clientInfo.name`) | `structuredContent` and output schemas | Images |
| --- | --- | --- |
| Codex (`codex-mcp-client`) | dropped: one copy, as `content` with its images | inline |
| Claude Code (`claude-code`) and any other client | kept | inline |
| Through this repository's gateway (`<outer> via macos-computer-use-gateway`) | as for the outer client | inline for Claude Code and Codex; saved as files for any other outer client (Executor) |

`tools/list` comes after `initialize`, so once the client confirms initialization the server
clears the registered tools' output schemas for a single-form client (the SDK reads them live;
no list-changed notification is sent). `structuredContent` is dropped only for tools without
a schema, so results never fail the SDK's output validation even for a client that lists
tools early.

Two variables override the choice; set them in the client's MCP server environment, or in the
gateway's environment for every Executor session:

| Variable | Values | Default |
| --- | --- | --- |
| `MACOS_COMPUTER_USE_STRUCTURED_CONTENT` | `auto`, `on` (both forms), `off` (content only, no output schemas) | `auto` |
| `MACOS_COMPUTER_USE_IMAGE_OUTPUT` | `auto`, `inline`, `file` | `auto` |

The gateway passes the outer client's name on, so a session behind it is shaped for that client.
Executor's scripts get both forms (they can read `structuredContent`; return `data.content` or
`data.structuredContent`, not `data`) and image files. An image file result replaces the image
block with

```json
{"imageFile":{"path":"<gateway dir>/images/<session>/image-….png","mimeType":"image/png","bytes":175445,"width":1078,"height":1066,"expiresInSeconds":1800}}
```

next to the usual capture metadata. Open the path with a tool that renders images (Claude Code's
Read) only when the pixels are needed. Files live in a per-session directory (0700, files 0600)
under the gateway directory (`MACOS_COMPUTER_USE_GATEWAY_DIR`), expire after 30 minutes, and are
removed when the session's server exits; directories left by crashed sessions are removed once
they are 30 minutes old. If a file cannot be written, the image is returned inline with a note.

## Measurements

`bun run e2e:perception` runs the same steps against a baseline build and this one, three
times each (median wall time from MCP request to reply, Apple silicon, Retina display), and
writes `results.json`, `summary.md`, the images and the text samples to
`artifacts/perception-<time>/`. Run of 2026-10-16 (`perception-2026-10-16T20-41-56-582Z`,
baseline 7f4529b, this branch merged with main 4acd59c):

| Call | Before | After |
| --- | --- | --- |
| `macos_observe`, 28-element fixture | 10,845 B JSON, 61 ms | 2,802 B text (−74 %), 64 ms |
| same, `filter: "interactive"` | — | 2,062 B (−81 %) |
| same, `format: "json"` | — | 8,734 B (−19 %) |
| `macos_find` for one button | (whole tree) | 280 B (−97 %), 76 ms |
| `macos_wait` returning its observation | 11,771 B | 3,746 B (−68 %) |
| `macos_screenshot`, 680×640 pt window | 1360×1344 px, 196 KB, ~2,440 image tokens, 150 ms | 1078×1066 px, 175 KB, ~1,530 tokens (−37 %), 134 ms |
| `macos_screenshot`, 1280×800 pt window | 2560×1664 px, 250 KB, ~5,680 tokens, 151 ms | 1330×864 px, 110 KB (−56 %), ~1,530 tokens (−73 %), 142 ms |
| same, `format: "jpeg"` | — | 107 KB, 130 ms |
| `macos_observe` + screenshot, 680×640 pt | 207 KB, ~5,260 tokens, 287 ms | 178 KB, ~2,260 tokens (−57 %), 297 ms |
| `macos_zoom` of one label | — | 160×54 px at 2 px/pt, 5.2 KB, 10 ms |
| `tools/list`, model-facing (`full`) | 30 tools, 41,545 B (~10.4k tokens) | 32 tools, 41,488 B |
| `tools/list`, `core` / `js-only` | — | 25,092 B (−40 %) / 1,419 B (−97 %) |
| `tools/list`, whole JSON on the wire | 58,446 B | `full` 59,177 B; `core` 33,213 B; `full` with structuredContent off 45,975 B (−21 %) |

Estimated tokens each client hands its model per call by default (`auto`), from
`perception-2026-10-16T20-58-04-531Z`; "Executor" is a script that returns the whole result,
which shows inline images as base64 text:

| Call | Claude Code before → after | Codex before → after | Executor before → after (via gateway) |
| --- | --- | --- | --- |
| `macos_observe` | 2,712 → 701 | 2,712 → 701 | 5,423 → 3,412 |
| `macos_observe` + screenshot | 5,263 → 2,262 | 2,825 without the image → 2,262 with it | 70,963 → 3,646 |
| `macos_screenshot` | 2,443 → 1,606 | 2,443 → 1,606 | 65,318 → 134 (path; viewing the file adds ~1,530) |
| `macos_find` | — → 70 | — → 70 | — |
| `macos_permissions` (plain JSON tool) | ~850, unchanged | ~850, unchanged | ~1,700, unchanged (both forms) |

Codex's catalog drops to 45,975 wire bytes (no output schemas); model-facing schema bytes are
the same for every client. With `MACOS_COMPUTER_USE_STRUCTURED_CONTENT=off` every client gets
the Codex column; `macos_wait` with its observation drops from 2,943 to 937 tokens for Claude
Code (Codex and whole-result clients see the same reduction only with `off`, since its
`structuredContent` keeps the full JSON).

"Model-facing" counts what a client turns into tool definitions (name, description, input
schema); the rest of the wire JSON is output schemas and annotations. Tokens are estimates:
text at four characters per token, images at width × height / 750. The API downsizes images
above its limits, so the "before" image costs are upper bounds; the default size also keeps
the pixels the model reasons about identical to the pixels the coordinates refer to.

eval-bench's `e2e/bench.ts` (10 repetitions, `artifacts/bench-token-cost-2026-10-16T20-33-25Z`,
compared with its `bench-main-7f4529b-2026-10-16T19-59-07-983Z` and
`bench-main-4acd59c-2026-10-16T20-13-57-018Z` baselines) agrees: observe −74 %, observe with
screenshot −57 % tokens, `macos_wait` with observation −68 %, screenshot −34 % tokens at the
same wall time (102.5 → 102.8 ms), schema +1 % (two more tools), `js` initialization +5 % (longer
`cua` documentation). Its `scroll` scenario and half of its task runs fail on this branch and
identically on main 4acd59c; 7f4529b passed them, so they come with main's scroll changes.

The suite also showed why zoom exists: at the default size Vision read the label
"Clicks: 0" as "Clicks: O", while the full-density zoom of the same capture read it
correctly.

## Verification

`bun run e2e:perception` (optionally with `MACOS_COMPUTER_USE_BASELINE=<checkout with dist/ and
build/macOS Computer Use Worker.app>`) checks, against the AppKit fixture:

- the default image fits 1568 px and 1.15 MP, matches its metadata, and a large window is
  actually downscaled; JPEG and full-density options work; invalid options are refused;
- Vision finds the button's text in the scaled image where its AX bounds map, and a click at
  that image pixel (converted with `pixelsPerPoint`) presses the button, through both
  `macos_click` and `cua` `click([x, y])`; `cua` `readText()` reports the same pixel space;
- zoom returns the region at full density from the same `captureId`, readable by OCR, in
  screen-point and image-pixel forms; after an action it still shows the old pixels and
  reports `actedSince`; ambiguous, outside, other-window and capture-less requests are refused;
- the text form lists ids that `macos_click` accepts, `structuredContent` keeps every field,
  the interactive filter drops static text, the JSON form drops default-valued fields, and
  OCR lines appear in text form;
- `macos_find` matches substrings and roles, honours `limit`, and reports no match as a result;
- `macos_wait` returns its observation as text with the full JSON in `structuredContent`;
- each profile publishes exactly its tools, an unknown profile stops the server, and the
  shortened action descriptions keep the dispatched-not-verified and lease-policy text;
- with `MACOS_COMPUTER_USE_STRUCTURED_CONTENT=off` no tool declares an output schema, results
  carry one form (text and images), errors keep their JSON code, and a bad value stops the server.
