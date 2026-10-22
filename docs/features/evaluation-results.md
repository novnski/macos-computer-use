# Evaluation: Results (2026-10-16, macOS 27.0.1, Apple M3 Max)

> Execution policy: [one reusable VM per version](reusable-vm.md). UI tests, fixtures,
> benchmarks and performance gates run only in guests. Older host/UTM examples are historical.

## Results (2026-10-16, macOS 27.0.1, Apple M3 Max)

Two labelled baselines: `main-7f4529b` (server and worker sources identical to main
`7f4529b`) and `main-4acd59c` (this branch after merging main `4acd59c`, "Fix audit findings
and expand native regression coverage", as `ea4ebb4`). Every number was taken on a shared Mac
while other sessions were building and testing. The tables below are `main-7f4529b`; the
merged-tree differences follow them.

### Call benchmark baseline

`artifacts/bench-main-7f4529b-2026-10-16T19-59-07-983Z/` (10 repetitions after one warm-up,
1-minute load average 7.5–11.8 on 14 cores, Node 24.14.1, worker build `c8eb182e49ee04e4`).
Tokens: text at 4 bytes per token; images at the high-resolution Claude estimate.

| Scenario | Median ms | p90 ms | Text bytes | Est. tokens | Notes |
| --- | --- | --- | --- | --- | --- |
| `tools/list` | 4.1 | 4.9 | 58,456 | 14,614 | 30 tools; largest `macos_wait` 5.2 KB, `macos_click` 3.6 KB, `macos_observe` 3.5 KB |
| `macos_permissions` | 1.5 | 2.3 | 3,379 | 845 | first call 486 ms (worker launch) |
| `macos_list_apps` | 9.3 | 9.5 | 20,235 | 5,059 | grows with the user's running apps |
| `macos_observe` (limit 500, 50) | 41.3 / 38.1 | 42.3 / 39.8 | 10,841 | 2,711 | 28 elements, 387 bytes per element |
| `macos_observe` (limit 10) | 38.3 | 43.2 | 3,383 | 846 | 338 bytes per element |
| `macos_observe includeScreenshot` | 223.9 | 228.2 | 11,296 + PNG | 5,262 | 1360×1344 PNG, 192 KB |
| `macos_screenshot` | 102.5 | 111.2 | 18 + PNG | 2,443 | 1360×1344 PNG (full Retina), 192 KB; 1,533 tokens at the legacy downscale |
| `macos_read_text` | 377.6 | 386.5 | 7,619 | 1,905 | an earlier run: first call 34.7 s and 1/10 `observation_changed` |
| `macos_click` (AXPress) | 302.4 | 306.1 | 190 | 48 | an earlier run: 401 ms |
| `macos_set_value` | 122.5 | 125.5 | 194 | 49 | |
| `macos_type_text` (background) | 163.5 | 165.9 | 194 | 49 | |
| `macos_press_key` (background ⌘A) | 160.5 | 162.0 | 194 | 49 | |
| `macos_scroll` | 521.1 | 526.4 | 237 | 60 | |
| `macos_wait` already true / no observation | 78.5 / 23.3 | 90.6 / 27.2 | 11,851 / 929 | 2,963 / 233 | the returned observation is 92 % of the reply |
| `macos_wait` valueChanged after a click | 49.4 | 52.3 | 949 | 238 | |
| `js` init (`cua.getApp`) / empty cell | 291.6 / 0.3 | 299.5 / 0.3 | 17,791 / 2 | 4,448 / 1 | init includes API docs and the initial tree |

`structuredContent` duplicates the text content byte for byte for every `invoke()` tool
(screenshots and `js` return none). Only a client that forwards both forms pays twice
(Executor code returning the whole result); Claude Code reads `content` and Codex reads
`structuredContent`. See the per-client table under the merged tree below.

| 10-step task | MCP calls | Median wall (sum of calls) | Text bytes | Est. tokens | Passed |
| --- | --- | --- | --- | --- | --- |
| single tools (5 × observe + action) | 10 | 2,128 ms | 55,283 | 13,824 | 10/10 |
| one `js` cell | 1 | 2,343 ms | 4 | 1 | 10/10 |

The `js` cell is not faster in tool time (`cua` observes before every action), but it is one
model turn instead of ten and returns 4 bytes instead of ~55 KB.

Finding: a `macos_click` sent by the same client 200 ms into a pending `macos_wait` is answered
only after the wait ends (click reply at 3.43 s for a 3 s wait timeout), so a wait cannot
observe the effect of an action the same session issues concurrently. Act first, then wait
with `fromValue`.

### Merged tree (`main-4acd59c`)

`artifacts/bench-main-4acd59c-2026-10-16T20-13-57-018Z/` (worker build `a1a4ec8eb5990b16`,
load 5.5–8), compared in `artifacts/bench-compare-2026-10-16T20-18-46-133Z.md`. Payloads
are unchanged except `tools/list` (+193 bytes, 58,649), and timings are within noise except:

- **Scroll direction regression.** `macos_scroll direction: "down"` in the background moves
  an AppKit scroll area **up** on this Mac (natural scrolling on): fixture scrollY 300.5 → 0
  with the reply `{"scroll":{"moved":true,"route":"wheel_event"}}`. `4acd59c` changed the
  wheel delta from `natural ? amount : -amount` to `-amount` for Chromium; the worker's
  effect check accepts movement in either direction, so the scroll-bar fallback does not run.
  Scrolls that start at the top look fine (the wheel cannot move, the fallback sets the
  scroll bar, 711 ms, 661-byte reply), which is why `e2e/run.ts` still passes. The bench
  alternates scroll direction from mid-list: 5/10 scrolls and 5/10 runs of each 10-step task
  failed (`artifacts/bench-scroll-probe-2026-10-16T20-20-56-358Z/`). Everything else passed.
- **Model-visible payload per client** (`artifacts/bench-main-4acd59c-2026-10-16T20-29-57-693Z/`,
  same payloads as 7f4529b apart from scroll):

  | Reply | Claude Code (content) | Codex (structuredContent) | Executor (whole result, upper bound) |
  | --- | --- | --- | --- |
  | `macos_observe` (28 elements) | 10,841 B / 2,711 tok | 10,841 B / 2,711 tok | 23,175 B / 5,794 tok |
  | `macos_observe includeScreenshot` | 11,296 B + image / 5,262 tok | 11,296 B, **no image** / 2,824 tok | 285,437 B / 71,360 tok |
  | `macos_screenshot` (no structuredContent) | image / 2,443 tok | image / 2,443 tok | 261,361 B / 65,341 tok |
  | `macos_list_apps` | 20,235 B / 5,059 tok | 20,235 B / 5,059 tok | 43,020 B / 10,755 tok |
  | `macos_wait` with observation | 11,854 B / 2,964 tok | 11,854 B / 2,964 tok | 25,329 B / 6,333 tok |
  | action reply (click, type, …) | ~190 B / 48 tok | ~190 B / 48 tok | ~460 B / 115 tok |
  | 10-step task, single tools | 13,931 tok | 13,931 tok | 29,841 tok |
  | 10-step task, one `js` cell | 1 tok | 1 tok | 11 tok |

  Claude Code and Codex pay for the JSON once; the duplication only reaches a model through
  Executor code that returns the whole result (JSON escaping makes it ~2.1×, and base64
  screenshots ~65–71k tokens). A Codex agent never sees the `includeScreenshot` image.
- Agent smoke on the merged tree: claude passed in 15.1 s (7 calls; 10 + 29,757 cache write /
  102,246 cached / 705 output tokens; $0.273), codex passed in 28.9 s (7 calls; 297,725 /
  252,416 / 569).
- Adapter dry run: unchanged (652 tasks, 84 calls valid against the merged `tools/list`).
- `bun run e2e` passed (`artifacts/e2e-2026-10-16T20-21-12-998Z`); its first attempt
  failed with `user_interaction_active` (external input reached the fixture) and passed
  on rerun.

### Integration tree (`integration/build-out` merged into this branch, 4383671)

`artifacts/bench-eval-bench-on-integration-2026-10-16T22-39-01-103Z/` (5 repetitions), compared
with `main-4acd59c` in `artifacts/bench-compare-2026-10-16T22-49-19-296Z.md`. Both 10-step tasks
pass 5/5 again: the scroll hotfix works here.

| Change | Claude Code view | Codex view | Wall time |
| --- | --- | --- | --- |
| `tools/list`: 30 → 40 tools, 58,649 → 151,156 bytes | 14.7k → 37.8k tokens | same | – |
| `macos_observe` (compact text content) | 2,711 → 841 tok (−69 %) | 2,711 → 3,058 tok (+13 %) | 41 → 59 ms |
| `macos_observe includeScreenshot` | 5,262 → 2,402 tok | 2,824 → 3,203 tok | 225 → 238 ms |
| `macos_screenshot` (scaled to 1078×1066) | 2,443 → 1,666 tok | same | 102 → 116 ms |
| action replies with an effect report | 48–60 → 185–286 tok | same | click 302 → 485, set_value 124 → 315, type 165 → 347, key 161 → 342 ms |
| `macos_wait` with observation | 2,964 → 1,079 tok | 2,964 → 3,294 tok | 86 → 113 ms |
| `js` init | 4,448 → 6,388 tok | same | 296 → 331 ms |

Findings on this tree:

- **Codex drops the server.** With all 40 tools, codex 0.162.1 reported that the
  macos-computer-use tools were not available (no call made); with `macos_batch` disabled
  (`--disable-tools macos_batch`) it passed in 25.8 s. `macos_batch`'s input schema alone is
  29,178 bytes; codex has a `tool_input_schema_max_bytes` limit. Claude Code still works.
- **Fixed cost per turn up 2.6×.** The schema growth doubled Claude's smoke cost: $0.587 for the
  same 3-click task (62,617 cache-write + 362,727 cache-read tokens) against $0.273–0.289 before.
- Agent smoke: claude passed (23.6 s, used `macos_find`); codex passed only without
  `macos_batch`; gemini skipped (ineligible account); opencode's default model
  ("ll-alpha-free") was retired by its provider (HTTP 410): pass `--opencode-model`.
- Runner mock on this tree: done, score 1 after reading the compact text observation format;
  adapter dry run unchanged; `bun run e2e` passed; `bun run check` (with the Chrome launch
  check over `eval/`) passed.

### Agent smoke

Task `click-increment` (fixture state +3 clicks), one temporary MCP config per CLI.

| CLI | Result | Wall | Model | Our calls | Tokens (input / cached / output) | Cost |
| --- | --- | --- | --- | --- | --- | --- |
| claude 2.1.301 | passed | 22.2 s | claude-opus-5-5 | 7 (4 observe, 3 click) | 16 + 29,723 cache write / 183,692 / 734 | $0.289 |
| codex 0.162.1 | passed on the second run | 26.4 s | default, not reported | 7 (4 observe, 3 click) | 266,495 / 221,056 / 411 | not reported |
| gemini 0.29.5 | not run: account ineligible (the suite now reports this as skipped) | 8.3 s | – | 0 | – | – |
| opencode 2.0.29 | failed twice | 241 s (timeout) | OpenCode Console default | 1 observe | 40,523 / 18,432 / 3,045 | $0 |

- codex: the first run refused every click ("the click tool requires approval, but
  approvals are disabled"): our mutating tools carry `destructiveHint`, which codex gates
  behind approval. `mcp_servers.mcu.default_tools_approval_mode="approve"` fixed it.
- gemini: the cached Google login is no longer eligible ("IneligibleTierError: This client
  is no longer supported for Gemini Code Assist for individuals"). Needs an API key or a
  migrated account; nothing on our side ran.
- opencode: version 2 reaches MCP tools through a code-mode `execute` tool. It found our
  tools and observed the fixture, then its model provider dropped the connection
  ("Transport: The socket connection was closed unexpectedly") and the CLI stayed alive
  until the timeout, both times. The suite now ends a run on such an error event.
- Claude narrowed its later observations itself (`limit: 5`, `depth: 2`); codex re-read the
  full tree each time, which is why its input is larger.

### Adapter dry run

652 task files loaded with no problems (MacArena `dcdc7d3`: 49 native, 151 macOSWorld port,
221 OSWorld port; macOSWorld `e2ca833`: 202 + 29 safety). 51 sample actions cover every
upstream action name: 27 mapped, 7 approximate, 13 unmapped (hover, press/release, F-keys,
off-display points), 4 control; all 84 produced calls validate against the live schemas.
Artifact: `artifacts/eval-dryrun-<stamp>/`.

A real run needs approval for:

| Item | Size or cost |
| --- | --- |
| MacArena UTM images (Hugging Face bucket `macpaw-research/MacArena`) | 121.0 GB download (MacArena.utm 66.9 GB, osworld.utm 54.1 GB), ~130 GB free disk |
| UTM | `brew install --cask utm`; at most 2 macOS VMs run at once, so the Tart VMs must be stopped or down to one |
| Local run, 200 tasks (MacArena native + macOSWorld port) | ~13 h; Claude Sonnet 5.5 ≈ $63 with prompt caching ($204 without), Opus 5.5 ≈ $109 ($409) |
| Original macOSWorld on AWS (231 tasks incl. safety) | `mac2.metal` Dedicated Host, 24 h minimum, ≈ $0.65/h (verify in the AWS console), ~58 h ≈ $38; Sonnet 5.5 ≈ $73 ($236), Opus 5.5 ≈ $126 ($472) |

Model costs assume 10 steps per task, ~6k new tokens per step and a ~16k-token fixed prefix
(tools/list + system prompt); `bun eval/adapter.ts plan` recomputes them.
