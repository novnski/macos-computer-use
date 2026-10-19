# Evaluation: benchmark, schema footprint, benchmark adapters, agent smoke

Four suites measure this tool layer rather than a model:

| Suite | Command | What it records |
| --- | --- | --- |
| Call benchmark | `bun e2e/bench.ts` | Per MCP call: wall time, text and `structuredContent` bytes, image pixels, estimated tokens |
| Schema footprint | part of `bun e2e/bench.ts` (`--only schema` for just this) | `tools/list` bytes and estimated tokens per tool |
| MacArena / macOSWorld adapter | `bun eval/adapter.ts dry-run` | Task loading and action/observation mapping onto our tools; no VM, no model |
| Real-agent smoke | `bun eval/agent-smoke.ts` | claude, codex, gemini, opencode headless against the fixture, scored by fixture state |

## Failure modes, written before implementation

Each item names the required behavior. A blocked or skipped measurement is recorded as
such, never as a number or a pass.

### Benchmark validity

1. **Measuring a failed call.** A call that returns `isError`, or an action whose effect
   the fixture does not show, produces a fast and meaningless timing. Every measured call
   records `ok`, every action is followed (outside the timed span) by a fixture-state
   check, and a scenario whose calls failed is reported `failed` with its error codes;
   its timings are kept but excluded from the summary medians.
2. **Missing permission.** Without Accessibility the fixture tree is empty; without
   Screen Recording screenshots and OCR fail. `macos_permissions` runs first; scenarios
   that need a missing grant are `blocked` with the reason, not timed.
3. **Noisy machine.** Several sessions build and test on this Mac at once. Each scenario
   records the 1-minute load average before and after, and every artifact states that
   timings were taken on a shared machine. Medians and p90 over N repetitions are
   reported, not single runs; the first call of each scenario is reported separately
   as `cold` because it includes worker launch, AX warm-up and capture-stream setup.
4. **Comparing different things across branches.** The fixture, the scenarios, the
   repetition count and the token heuristics come from the bench checkout; only
   `dist/server.js` and the worker bundle come from the checkout under test
   (`--checkout`). The artifact records both commits, the worker build ID, Node and
   macOS versions so two results are comparable only when those match.
5. **Payload double counting.** `invoke()` returns the same JSON as text content and as
   `structuredContent`. Bytes are recorded separately: `textBytes`, `structuredBytes`,
   `imageBytes` (decoded) and `imageBase64Bytes`. The token estimate states which parts
   it includes, and model-visible bytes are reported per client profile (Claude Code,
   Codex, Executor), because each client forwards a different part.
6. **Token estimates presented as measurements.** Text tokens use a fixed 4 bytes per
   token heuristic; image tokens use width × height / 750 after the client-side
   downscale each Claude generation applies (1568 px long edge and ~1.15 MP for older
   models; 2576 px and 3.75 MP for high-resolution models). Both are labelled estimates.
   No model API is called to count tokens.
7. **Unknown image formats.** Pixel size is read from the PNG `IHDR` or JPEG `SOF`
   header. Any other or corrupt image is recorded as `unknown` with its byte size, not
   as zero pixels, so a branch that switches format cannot silently look cheaper.
8. **Observation state drift.** Repeated clicks, typing and scrolling change the fixture.
   Scenarios read state before each measured action, alternate scroll direction from the
   current position, and keep typed text bounded, so repetition N measures the same
   operation as repetition 1.
9. **Taking the user's focus.** Every scenario uses background delivery; activation,
   formatted paste and foreground leases are not measured. The suite checks the
   frontmost app before and after and fails if a test app took the foreground.
10. **Leaking processes.** The fixture is killed and the private worker daemon is asked
    to `shutdown_if_idle` in `finally`, after waiting for any pending Screen Recording
    confirmation. The worker never uses the user's shared control socket.
11. **Branches with a different tool surface.** A scenario whose tool is missing from
    `tools/list` on the checkout under test (renamed, profiled out) is `skipped` with
    the reason; the run continues. Unknown extra tools still appear in the schema report.
12. **`js` cell semantics.** The first `js` call after a reset must be exactly one entry
    point. The `cua.getApp` initialization is measured as its own one-time row; the task
    cell is measured separately and verified by fixture state like the single-tool run.

### Schema footprint

13. `tools/list` may paginate. The report follows `nextCursor` until exhausted and fails
    if the same cursor repeats.
14. Bytes are the UTF-8 length of each tool's JSON as returned by the server (name,
    title, description, input and output schema, annotations), plus the split between
    description and schemas, so a smaller number cannot come from dropping a field the
    report silently ignores.

### Benchmark adapters (MacArena, macOSWorld)

15. **Upstream format drift.** Their repositories change. The adapter pins the commit it
    loaded, validates every task file against the fields it needs and reports unparsed
    or unsupported tasks with the reason instead of skipping them silently.
16. **Running untrusted upstream code.** Cloned repositories are data: the adapter reads
    task JSON and evaluation command strings and never executes their scripts, installs
    their requirements or imports their Python on the host. The one exception is the live
    runner's OSWorld-port harness, which must run upstream's Python graders; it does so in a
    sandbox (see "OSWorld port", failure mode 4).
17. **Action space mismatch.** Their agents emit screenshot-coordinate actions
    (pyautogui-style click, type, hotkey, scroll, drag). Each action maps to exactly one
    of our tool calls; an action with no faithful mapping (for example a raw
    `mouseMove` hover) is reported `unmapped`, never approximated by a different input.
    Every mapped call is validated against the input schema from our live `tools/list`.
18. **Coordinate spaces.** Their coordinates are screen pixels of a full-display
    screenshot; ours are screen points of an app window. The mapping converts through
    the display scale and refuses points outside the observed windows instead of
    clicking elsewhere.
19. **Observation mismatch.** They expect a full-screen screenshot (and optionally an AX
    tree); we return app-window captures and AX observations. The mapping documents what
    it gives the model in each mode and never claims parity it does not have.
20. **Cost and safety of a real run.** The dry run downloads no VM image, starts no VM and
    calls no model. A real run needs explicit approval for disk, VM time and model spend;
    the adapter prints those numbers and refuses `run` without `--approved`.
21. **Shared VMs.** Another session uses the Tart VMs. The adapter never starts, stops,
    clones or deletes a Tart VM in dry-run mode.

### Real-agent smoke

22. **Touching the user's configuration.** Each CLI gets a temporary MCP config (a file
    in a temporary directory, environment variables and flags only). No `mcp add`
    command runs and no user config file is written. Where a CLI also loads the user's
    own servers, the run disables them with flags if it can and records that it could not
    otherwise.
23. **Unauthenticated CLI.** A CLI that is not logged in is `skipped` with the reason;
    the suite never starts a login flow.
24. **Cheating the score.** Agents also have shell tools. Built-in tools are disabled or
    sandboxed where the CLI allows it, the transcript records which tools the agent
    called, and a pass requires both the fixture state and at least one call to our MCP
    server.
25. **Runaway cost or time.** Each run has a wall-clock timeout, a turn limit where the
    CLI supports one, and at most one task per CLI per invocation unless `--all-tasks`
    is given. Tokens and cost are copied from the CLI's own JSON output when it reports
    them, and recorded as unknown otherwise.
26. **Focus and leftovers.** Prompts ask for background work, `macos_activate_app` is
    disabled where the CLI allows it, the foreground policy still refuses activation,
    and the fixture and worker are cleaned up in `finally` as in the benchmark.

## Locking

Every command that launches the worker, the fixture, an agent CLI or a VM runs through
the shared lock on this Mac:

```bash
"$HOME/Library/Application Support/macos-computer-use/e2e-lock.sh" bun e2e/bench.ts
```

## Call benchmark (`e2e/bench.ts`)

The server runs as clients run it (`node dist/server.js`) with a private worker daemon
(`MACOS_COMPUTER_USE_WORKER_MODE=daemon` on a temporary socket, the staged test worker),
never the user's shared control socket. Each scenario makes one untimed warm-up call
(reported as `first`) and then `--repeat` measured calls; actions are preceded by an
untimed `macos_observe` and followed by a fixture-state check.

| Scenario | Call | Checked by |
| --- | --- | --- |
| `schema.tools_list` | `tools/list` | footprint report |
| `permissions` | `macos_permissions` (its warm-up launches the worker) | – |
| `list_apps` | `macos_list_apps` | – |
| `observe.default`, `observe.limit50`, `observe.limit10` | `macos_observe` at limit 500/50/10 | element count |
| `observe.screenshot` | `macos_observe includeScreenshot` | image header |
| `screenshot` | `macos_screenshot` | image header, `screenshot.png` saved |
| `read_text` | `macos_read_text` | OCR finds "Increment" |
| `click`, `set_value`, `type`, `press_key`, `scroll` | element or background input | fixture state |
| `wait.satisfied`, `wait.satisfied_no_observe` | `macos_wait` already true, with/without the returned observation | – |
| `wait.value_changed` | `macos_wait valueChanged` ended by a click 200 ms later | includes the 200 ms |
| `js.init`, `js.noop` | `js_reset` (untimed) + `cua.getApp`; an empty cell | – |
| `task.single-tools`, `task.js-cell` | the 10-step task below | fixture state |

The 10-step task is click Increment, click Increment, set the text field, scroll the list,
click Increment. With single tools every action needs a fresh observation (5 × observe +
5 actions = 10 MCP calls); the `js` cell does the same 5 actions in one call because `cua`
observes internally. Both are scored by the fixture (+3 clicks, exact text, scroll moved).

Rerunning on another branch uses that checkout's `dist/server.js` and worker build with this
checkout's fixture and scenarios, so results stay comparable:

```bash
lock="$HOME/Library/Application Support/macos-computer-use/e2e-lock.sh"
(cd ../other-worktree && bun run build)
"$lock" bun e2e/bench.ts --checkout ../other-worktree --repeat 10
bun e2e/bench.ts --compare artifacts/bench-A/result.json artifacts/bench-B/result.json
```

### What each client sends to the model

Raw reply bytes are not what a model pays for: each client forwards a different part of a
`CallToolResult` (read from the clients' code by the token-cost session, 2026-10-16). The
bench reports model-visible bytes and estimated tokens for each profile:

| Profile | What reaches the model | Consequence |
| --- | --- | --- |
| Claude Code | `content` only (text and images); `structuredContent` is ignored | the duplicated JSON costs nothing extra; images arrive |
| Codex | `serialize(structuredContent)` whenever it is non-null; `content` is dropped, images included | `macos_observe includeScreenshot` delivers no image to a Codex agent; tools without `structuredContent` (`macos_screenshot`, `js`) fall back to `content` |
| Executor | the whole `CallToolResult` handed to the agent's code | upper bound: both forms, with base64 image data counted as text, when the code returns the result unfiltered |

A server configuration, such as the token-cost branch's
`MACOS_COMPUTER_USE_STRUCTURED_CONTENT=off`, is benchmarked as its own labelled run:

```bash
"$lock" bun e2e/bench.ts --checkout <token-cost-worktree> --env MACOS_COMPUTER_USE_STRUCTURED_CONTENT=off --label token-cost-structured-off
```

`--only schema` needs no worker and no lock. `--server` points at a single `server.js`,
`--runtime bun` runs the server under Bun, `--only observe,task` limits scenarios (a prefix
matches `observe.*`). Exit codes: 0 passed, 1 failed, 2 blocked by a missing permission.

## MacArena and macOSWorld adapter (`eval/adapter.ts`)

Both upstream harnesses drive a VM from the host and grade with shell commands in the guest:

- **MacArena** (fork of OSWorld): a UTM VM per episode (`utmctl clone` of a base image,
  `admin`/`admin`), a Flask server in the guest on port 5000 that executes `pyautogui`
  commands, returns full-display screenshots and an accessibility tree, and runs grading
  scripts. Its 421 tasks are 49 native tasks, a 151-task English port of macOSWorld and
  221 OSWorld ports whose graders are OSWorld's Python getters and metrics.
- **macOSWorld**: AWS EC2 Mac (`mac2.metal` Dedicated Host) with per-task root-volume
  snapshot recovery, VNC input and SSH grading. 202 tasks in 5 languages plus a 29-task
  safety subset that pops a deceptive dialog mid-episode. A custom agent plugs in through
  `agent/template_for_custom_agent.py`.

Our adapter keeps their task setup and grading and replaces the agent side:

- **Native mode** (the benchmark of this tool layer): the model calls our MCP tools directly.
  The host opens an MCP session to `node dist/server.js` in the guest over SSH, runs the
  task's `pre_command`, waits `before_action_delay_seconds`, loops model ↔ tools for at most
  15 steps, waits `before_grading_delay_seconds` and runs the graders over SSH (binary
  grading: the first score-100 command printing `True` passes, as both upstreams do).
- **Translated mode**: an upstream agent's actions (Anthropic computer use, OSWorld
  `computer_13`, `pyautogui`) are executed through our tools, for baselines that reuse their
  agents. Coordinates go through `macos_layout` to the window under the point, a fresh
  `macos_observe` of that app and the action with `delivery: "foreground"`.

The dry run validates both without a VM: every task file parses, has an instruction and at
least one score-100 grader, and is classified; one sample per upstream action name is
translated and every produced call is validated against the live `tools/list` input
schemas; upstream source is scanned for action names the mapping does not know.

What the dry run found:

- 111 tasks grade the **frontmost** app or window. Our tools act in the background and
  refuse activation unless the user's foreground policy allows it, so the guest must run
  with the policy set to `always` and the agent must activate the app before finishing.
- 92 macOSWorld tasks reference `/Users/ec2-user` and need the AWS AMIs; the 151-task
  MacArena port runs locally in UTM instead (no safety subset there).
- No hover (`mouse_move`), no separate press/release (`mouseDown`, `keyDown`), no function
  keys and no whole-display screenshot: these are reported `unmapped`/`approximate`, never
  replaced by another input. Wheel clicks become pixels at a stated factor.
- Upstream observations are full-display screenshots; ours are app-scoped trees and window
  captures, so the Dock, menu bar and desktop need `macos_dock`, `macos_menu`,
  `macos_menu_extras` or `includeMenuBar`.

`bun eval/adapter.ts plan` prints the disk, VM time and model cost of a real run; `run`
refuses without `--approved`, and live episodes are the next stage after approval.

## Real-agent smoke (`eval/agent-smoke.ts`)

| CLI | Temporary MCP config | Built-in tools | Our activation tool | Usage source |
| --- | --- | --- | --- | --- |
| claude | `--mcp-config <tmp>/mcp.json --strict-mcp-config --setting-sources project` | `--tools ""` | `--disallowedTools` | `stream-json` result |
| codex | `--ignore-user-config` plus `-c mcp_servers.mcu.*` flags | `--sandbox read-only` | `disabled_tools` | `turn.completed` |
| gemini | `<tmp>/.gemini/settings.json` and `GEMINI_CLI_SYSTEM_SETTINGS_PATH`, `--allowed-mcp-server-names mcu` | `tools.exclude` | `excludeTools` | `stats` |
| opencode | `<tmp>/opencode.json` via `OPENCODE_CONFIG`, `--standalone` | `tools: {bash: false, …}` | tool disabled | step tokens and cost |

Tasks: `click-increment` (+3 clicks), `set-text` (exact text) and `fixture-pid` (answer
contains the fixture's pid; needs no permission). A pass needs the fixture state and at
least one call to our server. `--print` writes the configs and commands without running
anything.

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

## Live MacArena runner (`eval/runner.ts`)

### Failure modes, written before implementation

VM lifecycle

1. **Shared VM capacity.** Virtualization.framework runs at most two macOS guests at once,
   and other sessions use the Tart VMs. Preflight counts running Tart and UTM macOS VMs and
   refuses to start an episode at two; it never stops, deletes or clones a Tart VM.
2. **Dirty state between episodes.** Every episode runs in a fresh APFS clone of the prepared
   base image (`utmctl clone`), which is stopped and deleted in `finally`, including after a
   crash, timeout or cost-cap abort. A clone left over by a killed runner is recognised by its
   `mcu-ep-` prefix and removed by the next preflight. The base image is never started for
   an episode.
3. **Guest not ready.** IP lookup (`utmctl ip-address`, then the host DHCP lease for the VM's
   MAC address) and SSH readiness have deadlines; a guest that does not come up fails the
   episode as `infrastructure` (not scored as a model failure) and is retried at most once.
4. **Host contamination.** Upstream `pre_command`s and graders (conda, osascript, defaults)
   run only inside a guest over SSH. The local provider exists for the mock episode and
   refuses every upstream task; it runs only the built-in fixture tasks.
5. **Credentials.** SSH uses a dedicated key in the runner's state directory. `prepare-base`
   installs it with the image's published default password (MacArena's provider uses `admin`;
   override with `MACARENA_GUEST_PASSWORD`), passed through `SSH_ASKPASS` from the environment
   and to `sudo` on stdin, never on a command line, in a file in the repository or in artifacts.
   The model API key is read only from `ANTHROPIC_API_KEY` at run time and never written.

Our server in the guest

6. **Stale or mismatched build.** The prepared base records the checkout commit and worker
   build ID it was staged from; an episode refuses to run when the host build differs, unless
   the base is prepared again.
7. **Missing permissions in the guest.** Preflight of each episode calls `macos_permissions`
   through the guest server; without Accessibility and Screen Recording the episode is
   `infrastructure`, never a model failure. TCC rows are written only in a disposable guest
   with SIP disabled; otherwise the user grants once in the VM window before the base is saved.
8. **Foreground-graded tasks.** 111 tasks grade the frontmost app, so the guest's foreground
   policy is set to `always` in the base image (disposable test hardware only).

Agent loop

9. **Runaway cost.** A run-level cap (`--max-usd`, required) and a per-episode cap are checked
   before every model call against the spend so far plus the worst case of that call (its
   estimated input at the uncached price plus `max_tokens` of output). Reaching a cap stops
   the episode (`cost_cap`) and, for the run cap, the run; spend is restored on resume.
10. **Runaway episodes.** A step limit (model turns, default 15 as upstream), a tool-call
    limit and a wall-clock limit end the episode as `step_limit` / `timeout`; it is still
    graded, because the task may already be done.
11. **Uncertain actions.** A tool error or a timed-out tool call is returned to the model as an
    error result; the runner never replays an action itself.
12. **Model API failures.** Refusals (`stop_reason: "refusal"`) end the episode as `refused`;
    rate limits and server errors use the SDK's bounded retries and then fail the episode as
    `infrastructure`. History is append-only (preserved thinking).
13. **Wrong payload shape.** MCP tool schemas are converted to API tool definitions and
    validated (name pattern, object schema) before the first call; images go back as image
    blocks, text as text. The mock run writes the exact request bodies for inspection.

Scoring, progress and artifacts

14. **Grading semantics.** Upstream binary grading: graders with score 100, in order; the
    first whose output contains `true` (case-insensitive) passes. A grader that fails to run
    is recorded with its output and scores 0 for that grader. OSWorld-format tasks (Python
    evaluators) are graded by upstream's own Python (see "OSWorld port").
15. **Interrupted runs.** Each finished episode appends one line to `progress.jsonl`; `--resume`
    skips finished tasks and keeps the run's spend. An episode interrupted mid-way has no line
    and is rerun from a fresh clone.
16. **Unverifiable results.** Every episode writes its task, transcript, tool calls with timing
    and payload bytes, screenshots, grader commands and outputs, usage and cost.

### How the runner works

| Piece | Implementation |
| --- | --- |
| VM lifecycle | `eval/lib/vm.ts` `UtmProvider`: `utmctl clone <base> --name mcu-ep-<task>-<attempt>` (with `--vm-dir <folder>` or `MCU_EVAL_VM_DIR`: an APFS file clone in that folder with its own UUID and a random MAC, registered by opening it in UTM; sources and bases live there too, such as on an external SSD), `start --hide`, IP from `utmctl ip-address` or the host DHCP lease for the VM's MAC, SSH readiness, then `stop` + `delete` in `finally`; leftover `mcu-ep-` clones are removed before a run. Refuses to start when two macOS guests (Tart + UTM) already run. |
| Round reports | `bun eval/report.ts --round <name> --out <dir> [--previous <report.json>] <run dir>...`: per-suite and per-category scores (also on reachable tasks: tasks needing an app the image lacks are unreachable), outcomes (passed, said DONE but the check failed, said FAIL, out of steps, cost cap, infrastructure), tool errors in failed tasks grouped by `tool:code` with example tasks, newly passing and newly failing tasks against the previous round, and one entry per failed task with its errors, last words and artifact path. Writes report.md and report.json. |
| Our server in the guest | `prepare-base` (one time) clones the imported MacArena VM to `macarena-mcu-base`, rsyncs the host's Node, `dist/`, `node_modules/` and the signed worker to `/Users/admin/mcu`, sets the foreground policy to `always`, grants the worker (TCC rows only with SIP off and passwordless sudo; otherwise one manual grant in the VM window), checks `macos_permissions` through the guest server and records the build in `BASE.json`. Episodes refuse a base built from a different commit or worker. |
| MCP transport | `ssh -T admin@<guest> env … node /Users/admin/mcu/dist/server.js` as a stdio MCP transport; the worker starts in the guest's GUI session through LaunchServices. |
| Agent loop | `eval/lib/agent.ts`: every MCP tool as an API tool (schemas checked), a static operating prompt with the task as the first user message, tool results back as text and image blocks, append-only history. Claude Sonnet 5.5 (`claude-sonnet-5-5`) through the official SDK, `@anthropic-ai/sdk` 0.135.0 pinned in `eval/package.json` (`eval/lib/models.ts`, typed with the SDK's beta message types): `effort: medium`, server-side refusal fallback (`fallbacks: "default"`), bounded SDK retries and typed errors (an API failure ends the episode as `infrastructure`). |
| Prompt caching | Tools + the static system prompt are one prefix shared by every episode, with an explicit breakpoint on the system block; automatic caching (top-level `cache_control`) covers each episode's growing history. Our MCP tools are sent as custom tools, not Anthropic's computer-use toolset (`computer_toolset_20260801` on Sonnet 5.5), because the benchmark measures this tool layer. Token counts in the runner are estimates (4 characters per token, images at 4,784); exact counts need `countTokens`, an API call the runner does not make. |
| Limits | 15 model turns, 45 tool calls, 15 minutes, $1 per episode and a required run cap (`--max-usd`), each checked before every model call against the worst case of that call. |
| Scoring | upstream binary grading over SSH: score-100 graders in order, the first printing `true` passes. OSWorld-port tasks: upstream's `DesktopEnv.evaluate` through `eval/osworld/harness.py` (see "OSWorld port"). |
| Progress and artifacts | `artifacts/macarena-run-<stamp>/plan.json`, `progress.jsonl` (one line per finished episode; `--resume` skips them and keeps the spend), `summary.md`, and per episode `request-1.json` (exact body), `transcript.jsonl`, `tool-calls.jsonl` (timing, bytes, errors), `images/`, `setup.json`, `grade.json`, `summary.json`. |

### Verified without a VM, a download or model spend

- `bun eval/runner.ts preflight` reports each go/no-go item (on this Mac now: UTM, SSH key,
  base image, SDK and API credentials missing; capacity 0 of 2 guests in use; 239 GB free).
- `run` and `prepare-base` refuse without `--approved` / `--approved-vm`.
- Mock episodes (`bun eval/runner.ts mock`, local provider, scripted model, this checkout's real
  server and worker, the native fixture), `artifacts/runner-mock-2026-10-16T22-00-41-383Z/`:
  2/2 `done`, score 1, 8 model turns and 7 tool calls each; the fixture grader passed.
- `--stop-after 1` then `--resume` finished the second planned episode and carried the spend;
  resuming that run with `--episodes 3` extended the plan, ran only the third episode (3/3,
  $0.25 estimated in total).
- With a window capture first (`artifacts/runner-mock-2026-10-16T22-16-09-100Z/`): the PNG
  (1360×1344) went back to the model as an image block, was saved under `images/`, and the
  transcript references the file instead of base64; done, score 1, 9 turns.
- The `never-done` policy stopped at `--max-steps 4` (`step_limit`, graded 0).
- `--max-usd 0.01` stopped before the first call (`run_cost_cap`, $0 spent).
- After installing the SDK, `tsc` checks every request field against its types (fallback
  `"default"`, both cache breakpoints, `output_config.effort`, the beta header), and a mock
  episode (`artifacts/runner-mock-2026-10-16T22-35-24-400Z/`) wrote the request body with the
  static system block; preflight finds the SDK and asks only for `ANTHROPIC_API_KEY`.
- `prepare-base` refuses a guest older than macOS 14.2 and a Homebrew-linked Node (this Mac's
  Node 24.14.1 from fnm links only system libraries).
- The first request body shows what Sonnet 5.5 would receive: 30 tools (41,982 bytes),
  `cache_control: {type: "ephemeral"}`, `output_config.effort: "medium"`, the fallback beta.

Not verified: anything involving UTM, SSH into a guest (including the password login that
installs the key), the MacArena image, the guest's SIP state and TCC, a real Anthropic call and
real usage numbers. These need the approvals below.

### Go/no-go for a real run

Each phase needs the user's go. Commands that start VMs run through the shared lock;
`--stop-after` keeps each lock hold short so other sessions' suites can run in between.

1. **Read-only check, no approval needed:** `bun eval/runner.ts preflight`.
2. **Installs and download (approval: ~67 GB for the MacArena suite, 121 GB with the
   macOSWorld port):**

   ```bash
   brew install --cask utm && open -a UTM   # creates UTM's container folder; quit UTM afterwards
   bun install --cwd eval                   # the pinned SDK (already installed in this worktree)
   B=https://huggingface.co/buckets/macpaw-research/MacArena/resolve/MacArena.utm
   D="$HOME/Library/Containers/com.utmapp.UTM/Data/Documents/MacArena.utm"
   mkdir -p "$D/Data"
   for f in config.plist screenshot.png Data/AuxiliaryStorage Data/D2182EDC-17EE-4D3C-BB64-EFF39D66D950.img; do curl -L --fail -C - -o "$D/$f" "$B/$f"; done
   ```

   The macOSWorld port needs `osworld.utm` the same way (54.1 GB, disk
   `Data/60AA2C8B-33B3-40A2-B899-4E33E4E26661.img`).
3. **Base image (approval: one UTM VM started; Tart guests must leave a free slot):**

   ```bash
   lock="$HOME/Library/Application Support/macos-computer-use/e2e-lock.sh"
   bun eval/runner.ts keygen
   "$lock" bun eval/runner.ts prepare-base --source MacArena --approved-vm
   ```

   It installs the SSH key itself (image password, see failure mode 5), stages our build, sets
   the foreground policy and, when the guest's SIP is off, writes the worker's TCC rows.
4. **Pilot (approval: model spend up to $2):**

   ```bash
   export ANTHROPIC_API_KEY=…
   bun eval/runner.ts preflight          # every line GO
   "$lock" bun eval/runner.ts run --suite macarena --limit 3 --max-usd 2 --approved
   ```

5. **Full MacArena suite (approval: up to $25 for 49 tasks; ~$15 expected with caching):**

   ```bash
   D=<pilot run dir>    # resuming with the whole suite extends the pilot's plan and keeps its spend
   for chunk in $(seq 1 10); do
     "$lock" bun eval/runner.ts run --suite macarena --max-usd 25 --approved --stop-after 5 --resume "$D" || break
   done
   ```

   Then `--suite macosworld-port` (151 tasks, ~$47 expected, cap $60) after the second image.

Manual steps that may be unavoidable (each reported by the command that needs it):

- UTM may ask once to allow `utmctl` to control it (an Automation prompt on this Mac).
- If the MacArena guest runs with SIP enabled, its TCC database cannot be written: allow
  "macOS Computer Use Worker" under Accessibility and Screen & System Audio Recording in the
  guest's System Settings (UTM window), then `prepare-base … --wait-for-grant`. Every later
  episode clones the granted base, so this happens once.

No-go conditions: a NO-GO line in preflight, two macOS guests already running (stop a Tart VM
yourself; the runner never does), a base built from another commit (prepare it again), or
spend approaching the approved cap. UTM shows a window for each running VM, so run it when
windows appearing on this Mac are acceptable.

### OSWorld port (`--suite osworld-port`)

MacArena's third suite is OSWorld's tasks ported to macOS (221 tasks in
`evaluation_examples/osworld/`: Chrome, GIMP, LibreOffice Calc and Writer, Thunderbird, VS Code,
OS and multi-app tasks). Their setup (`config`) and grading (`evaluator`) are upstream Python:
`SetupController` steps, getters that fetch files and state from the guest, and metric functions.
Upstream runs them on the host against a Flask server it starts in the guest
(`vm_files/server/main.py`, port 5000) and against the guest's Chrome DevTools port (9222).

#### Failure modes, written before implementation

1. **Reimplementing upstream drifts from it.** Setup steps and getters are not rewritten. The
   harness imports upstream's own `SetupController`, getters, metrics and `DesktopEnv.evaluate`
   (with the conjunction, `infeasible` and FAIL rules), and the guest side of every request runs
   upstream's own Flask handlers.
2. **A long-lived server in the guest.** No server runs while the agent works. Each request is
   one SSH command (`guest.exec`, with the request on stdin) that hands it to `main.app`'s test
   client and exits; nothing listens on port 5000.
3. **Apps started by setup hold the SSH channel open.** The bridge's stdio go to a log file in
   the guest, so a launched LibreOffice or Chrome never inherits the SSH session's pipes and the
   command returns.
4. **Upstream code on the host.** This is the one place the runner executes upstream code on
   this Mac (adapter rule 16 still holds for the adapter). It runs in a venv with only the
   graders' dependencies (`eval/osworld/requirements.txt`), with `python -I -B`, with an
   environment of PATH, HOME, LANG and its own temporary folders only (never the runner's, which
   holds the API key),
   and under `sandbox-exec` with file writes allowed only in the episode's `osworld/` folder.
   Upstream's `.env` loading is stubbed, as are the OCR, audio, video and Google Drive modules
   that no task in the port uses.
5. **Upstream errors look like scores.** Upstream swallows most setup failures (a failed launch
   only logs). Every request is journaled in `setup.json` / `grade.json` with its HTTP status,
   SSH exit code and command return code; an exception in setup is an `infrastructure` episode
   (retried once on a fresh clone); an exception in grading scores 0 with `error: grader: …` in
   the summary and is not retried, because the model's work cannot be replayed.
6. **"Infeasible" tasks need the agent's last action.** Upstream scores them 1 when the last
   action is FAIL and scores every other task 0 after a FAIL. The runner passes
   `--agent-failed` when the model's final message starts with `FAIL`.
7. **Chrome steps need the guest's port 9222.** Upstream connects Playwright over CDP to
   `<guest>:9222`, which its own setup forwards to Chrome's port with `socat`. The guest's
   address comes from the UTM provider; tasks refuse to run without it.
8. **Partial credit.** Some metrics return fractions (text similarity, the mean of several
   checks). The episode keeps the upstream score; round reports count only 1 as passed.
9. **Unrunnable tasks must be visible.** `bun eval/runner.ts osworld-support` lists every task
   with the reason it cannot run: upstream code that does not resolve, or a reason recorded in
   `eval/osworld/unsupported.json` from no-agent checks in a guest. `run` skips listed tasks.

#### How it runs

| Piece | Implementation |
| --- | --- |
| Task selection | `run --suite osworld-port` loads `evaluation_examples/osworld/` (`evaluator: upstream_python`), skips the tasks in `eval/osworld/unsupported.json`, and uses the OSWorld base (`osworld-mcu-base`). |
| Per-episode environment | The guest helper that answers permission prompts (as for the other suites) and `sudo mdutil -a -i on`, as upstream's `install.sh` does before every task. Upstream's conda environment `server` is already in the image; nothing is installed per episode. |
| Setup | `eval/osworld/harness.py setup`: upstream's `DesktopEnv._set_task_info` and `SetupController.setup(config)` (download on the host with upstream's cache, then upload; launch; execute; open; activate and close window; Chrome tabs over CDP; browse history). Then upstream's 10-second wait before the first observation. |
| Guest requests | Each request for `http://<guest>:5000` becomes one `guest.exec`: the request on stdin, `eval/osworld/guest-bridge.py` hands it to upstream's `main.app` test client in the conda environment `server` (from `/tmp/mcu-osworld`, outside the user's home), the response comes back on stdout. About 1.5 s per request. |
| Grading | `harness.py evaluate`: upstream's `DesktopEnv.evaluate` (postconfig steps, getters, metric functions, `and`/`or` conjunction, `infeasible`). The score is upstream's float. |
| Artifacts | Per episode, besides the usual files: `osworld-setup.json` / `osworld-evaluate.json` (result and request journal), `osworld-*.log` (upstream's logging; `kill -USR1 <harness pid>` adds every thread's stack), `osworld/cache/` (downloaded and fetched files). |
| No-agent checks | `run … --no-agent done` (or `fail`) ends every episode at once, no model and no spend: it checks a task's setup and grader in a real guest. |
| Support list | `bun eval/runner.ts osworld-support` writes `artifacts/osworld-support-<stamp>/support.{json,md}`. |

Host setup, once per checkout that runs the runner: `bun eval/runner.ts setup-osworld`. It is
idempotent and needs `git` and `uv` (`brew install uv`) and network access. It creates two
gitignored paths, both relative to the checkout:

- `eval/vendor/MacArena`: MacArena at the pinned commit `dcdc7d3` (`macarenaCommit` in
  `eval/lib/osworld.ts`). It clones the repository, or moves a clean existing clone to that
  commit; the other suites read the same clone. `run --suite osworld-port` refuses any other
  commit, because the support list was checked against this one.
- `eval/.venv-osworld`: Python 3.11 through uv, with only `eval/osworld/requirements.txt`
  (about 670 MB; Playwright's driver only, no browser).

It ends by importing upstream's code once and counting the tasks that resolve. From a fresh
clone of the branch it took 37 s with uv's cache warm. Then, with the OSWorld base prepared
(`prepare-base --source osworld-src`) and the shared lock:

```bash
lock="$HOME/Library/Application Support/macos-computer-use/e2e-lock.sh"
V=/Volumes/iulianT7/macos-computer-use/vms
bun eval/runner.ts setup-osworld                                     # once per checkout
bun eval/runner.ts osworld-support                                   # host only
"$lock" bun eval/runner.ts run --suite osworld-port --vm-dir "$V" --approved --keep-clones \
  --max-usd 1 --no-agent done --tasks <id,...>                        # setup + grader, no model
"$lock" bun eval/runner.ts run --suite osworld-port --vm-dir "$V" --approved --keep-clones \
  --max-usd 40 --stop-after 5 --resume <run dir>      # the suite in chunks (round 2: ~$0.12/task)
```

#### Support

**220 of 221 tasks run** (`bun eval/runner.ts osworld-support`,
`artifacts/osworld-support-2026-10-17T22-50-09-529Z/`). Every task's setup steps, getters and
metrics resolve in upstream's code (launch, download, execute, open, sleep, activate and close
window, Chrome tabs over CDP, browse history; 29 getter types; 69 metric functions; 26
"infeasible" tasks). One task is skipped (`eval/osworld/unsupported.json`):

| Task | Reason |
| --- | --- |
| `chrome/7b6c7e24` (delete Amazon's tracking data) | Its grader passes with no agent: `get_cookie_data` reads Chrome's default profile (`~/Library/Application Support/Google/Chrome/Default/Cookies`), but the task's Chrome runs with `--user-data-dir=~/user-data-dir`, so the cookies it checks are never seen. The no-agent check scored 1. |

Checked in guests with no agent (`--no-agent done`, 2026-10-18), on tasks chosen so that each
covers a different app, getter and setup combination: 41 tasks, every setup and grader ran with
no failed request, and all scored 0 except the cookie task above.

- OSWorld base from `1372cda`: one OS task (`os/4d117223`,
  `artifacts/no-agent-run-2026-10-17T21-33-54-508Z/`) and 20 Chrome tasks
  (`artifacts/no-agent-sample-2/`). These covered profile files for do-not-track, safe browsing,
  search engine, font size, profile name and auto-delete; bookmarks; history after
  `update_browse_history`; cookies; the accessibility-tree URL; CDP tab, page and HTML getters;
  desktop shortcuts; and an infeasible task.
- Round-3 base from `38fee2c` (`artifacts/no-agent-sample-3/`): 3 more Chrome, 3 GIMP (palette
  and structure similarity, GIMP's config file, an infeasible task), 2 LibreOffice Calc (table
  comparison after upstream's save hotkey), 2 LibreOffice Writer and 10 multi-app tasks
  (archives, PDFs against cloud files, docx tables, terminal commands, Chrome tabs and
  bookmarks after file setup).

Setup took 11–50 s and grading 9–167 s; the 167 s were upstream's retries of a missing result
file, 15 s per file. A guest request takes 1.5–2.1 s (median; p90 2.2–4 s while round 3 ran on
the other slot). An episode with no agent takes 2–4 minutes including the boot.

Real episodes (the orchestrator, round-3 base, `artifacts/macarena-run-2026-10-18T01-09-55-029Z/`):
`chrome/06fe7178` done with score 1 in 6 steps, `os/4d117223` done with score 1 in 5 steps, and
`libreoffice_calc/0a2e43bf` at the step limit with score 0 in 15 steps (a real miss). Every
grade.json came from the upstream grader, at $0.35 in total.

Upstream's FAIL rules were checked on the host with a stub guest: an infeasible task scores 1
after FAIL and 0 after DONE, and a feasible task scores 0 after FAIL.

Not yet checked in a guest: Thunderbird and VS Code tasks and three more OS tasks; the sample's
last 10 tasks are listed in the hand-over note, and the slot went back to the benchmark rounds.
They use the same request types as the checked tasks (downloads, uploads, execute and launch
steps, `/file` reads, command-line getters).

Notes for reading scores: 31 tasks were written for upstream's proxy, which upstream (and this
runner) leaves off; Chrome tasks load live websites, and setup downloads come from Hugging Face
and Google Drive at run time. Chrome in the published OSWorld image updates itself while it runs
(139 to 155 within one episode); `prepare-base` removes Google's updater since `7df15fa`, so
bases built from then on keep 139.0.7258.155.

## Lab VMs (`eval/lib/lab.ts`, `run --lab`)

Every benchmark run and every E2E suite runs in long-lived headless Tart VMs; nothing drives the
user's screen. `mcu-macarena` (MacArena image) and `mcu-osworld` (the image of the macOSWorld and
OSWorld ports) are the benchmark labs, made from the prepared UTM bases with
`eval/lab/from-utm.py` (APFS clones of the disk and auxiliary storage, the same hardware model and
machine identifier). `mcu-macos-27` is the test VM of `scripts/vm-e2e.ts`.

A full round can use a second OSWorld lab, `mcu-osworld2` (`lab reset osworld2` clones it from
`mcu-osworld-golden`; Tart gives the copy its own MAC, SSH 127.0.0.1:2203). Apple allows two macOS
guests at a time, so `lab up`, `sync` and `reset` without names take only `macarena` and
`osworld`. In a full round the OSWorld lab runs the macOSWorld port and the first part of the
OSWorld port, and the MacArena lab's slot goes to `osworld2` for the rest once MacArena is done;
with one OSWorld lab, round 4 took about seven hours.

### Failure modes

1. **A VPN kill switch blocks the guests.** NordLayer routes all networks through its tunnel
   (`includeAllNetworks`), so macOS drops vmnet's bridge: UTM and Tart's default NAT guests got
   no DHCP lease and SSH never connected, and the runner waited up to four hours. The labs use
   gvproxy's userspace network instead (`eval/lab/tart-net.py`: Tart's `--net-fd` socket to
   gvproxy in vfkit mode). The guest's connections out become ordinary host sockets that go
   through the VPN; its SSH and Chrome debugging port are forwarded to 127.0.0.1. Checked with
   NordLayer connected: SSH 10 s after start, `curl https://www.apple.com` 200 from the guest.
2. **A clone and boot per task.** UTM episode clones cost about 35 s per task (clone, boot,
   lease, SSH) plus a UTM window. Upstream MacArena runs every task in one VM and restarts it
   between tasks without reverting the disk (`desktop_env/providers/utm/provider.py`). The lab
   runs every task in the same live VM; between tasks it quits every app, the previous server and
   worker, stray system alerts and Finder's windows, and clears loginwindow's relaunch list
   (`softResetScript`). An environment failure is retried after a full reboot.
3. **A new build loses its grants.** The worker keeps the host's Apple Development signature, so
   the guest's TCC rows (keyed by its designated requirement) hold for every build. `lab sync`
   copies the build in about 20 s and checks Accessibility, Screen Recording and the `always`
   policy through the guest's own server; no prompt appears.
4. **A stale build answers.** `run --lab` refuses unless the guest's `BASE.json` names this
   checkout's server tree and worker build (`lab sync` writes it).
5. **Two macOS guests at most.** Apple's Virtualization framework runs two macOS guests at once,
   so the test VM and one lab, or both labs, run together; `ops/lab-round.sh --one-slot` keeps
   one slot for the test VM.
6. **A test VM tied to one checkout.** A running Tart VM keeps the shares it started with, so
   `vm-e2e.ts` exchanges files through `~/Library/Caches/mcu-vm/<vm>/out/` instead of a checkout's
   `artifacts/`; any checkout (the fixer's, the gate's) can run suites in the same VM in turn,
   under the shared lock.

### Commands

```bash
bun eval/runner.ts lab up macarena            # headless, SSH 127.0.0.1:2201
bun eval/runner.ts lab sync macarena          # this checkout's build into the guest
bun eval/runner.ts run --suite macarena --lab macarena --max-usd 10 --approved
bun eval/runner.ts lab status                 # running or stopped, and which build
bun eval/runner.ts lab down macarena
```

## Performance gate (`bun e2e/bench.ts --gate <baseline result.json>`)

Speed is a merge requirement: nothing merges into main that is slower than main. The baseline
is a bench of main's commit on the same Mac. Capture times on this Mac drift with load and time
of day (main 7f4529b's own screenshot went from 102 ms when recorded to 141–155 ms a day later),
so gate a branch against main benched alternately with it (`--checkout <main worktree>`, two
rounds each) rather than against an old recording. The latest recording of main is
`main-7d92921` (`artifacts/bench-ab3-2-trunk-2026-10-17T03-35-44-012Z/`). The gate compares a
fresh bench run (or `--candidate <result.json>`) with a baseline result and exits non-zero on
any breach.

| Check | Budget |
| --- | --- |
| Actions (click, type, press_key, scroll, set_value) | p50 ≤ baseline + 10 ms and p95 ≤ baseline + 25 ms; the scenario must pass |
| Observe and screenshot (`observe.default`, `observe.limit10`, `observe.screenshot`, `screenshot`) | p50 no slower (5 % noise allowance, `--gate-noise`); model-visible tokens ≤ baseline for each client profile |
| `tools/list` in the default profile | ≤ 45,000 bytes |
| 10-step task (single tools and one `js` cell) | every run passes; median wall time no worse (same noise allowance); tokens per client profile ≤ baseline |

### Failure modes, written before implementation

1. **Load flakes.** Timings come from medians and p95 over the run's repetitions (use
   `--repeat 20` for a gate run); the 5 % allowance applies only to the "no slower" checks,
   never to the fixed +10/+25 ms action budgets. Both runs' load averages are printed.
2. **Missing measurements.** A check whose scenario is missing, blocked or failing in the
   candidate fails (the gate cannot prove it is not slower); a check the baseline cannot
   support is reported `n/a`, never as a pass.
3. **Baselines without client profiles.** Results older than the per-client profiles are
   gated through the same derivation for both sides: Claude Code = text + image tokens,
   Codex = `structuredContent` tokens when present (else the content view). The Executor
   profile needs the whole raw result, so it is `n/a` against such a baseline.
4. **p95 from few samples.** p95 is taken from measured samples (nearest rank); with 10
   repetitions it is the maximum, so a gate run should use at least 20.
5. **Mismatched runs.** The table prints both commits, worker builds and repetition counts;
   a candidate with fewer than 10 measured repetitions is flagged in the header.

### Gate run on the trunk (integration/build-out 90bd2f9)

`artifacts/bench-trunk-90bd2f9-2026-10-16T23-17-48-309Z/gate.md` (20 repetitions, load 4.9–6.8,
lower than the baseline's 7.5–11.8): **FAIL, 23 breaches.**

| Area | Baseline → trunk (p50) | Budget | Likely cause |
| --- | --- | --- | --- |
| click / type / press_key / scroll / set_value | 302 → 499, 164 → 343, 161 → 339, 521 → 702, 123 → 316 ms (p95 +180–286 ms) | +10 ms p50, +25 ms p95 | a constant ~180–195 ms per action: the effect report's settle wait and before/after reads |
| observe default / limit 10 / with screenshot | 41 → 59, 38 → 51, 224 → 240 ms | no slower | compact formatting and the untrusted-data notice |
| screenshot | 103 → 131 ms | no slower | downscaling before encoding |
| Codex tokens (observe, observe+screenshot, 10-step task) | +13 %, +13 %, +19 % | ≤ baseline | larger `structuredContent` (notice and new fields) |
| `tools/list`, default profile (`full`) | 58,456 → 151,156 bytes (30 → 40 tools) | ≤ 45,000 | new tools; `macos_batch` alone is 29 KB. The baseline itself is over this budget |
| 10-step task wall | 2,128 → 3,189 ms (single tools), 2,343 → 3,249 ms (`js` cell) | no worse | the per-action cost × 5 |
| `js` cell reply | 1 → 70 tokens | ≤ baseline | the untrusted-data notice on every cell |

Passing: Claude Code tokens for observe (−69 %), observe with screenshot (−54 %), screenshot
(−32 %) and the single-tools task (−61 %); Codex screenshot tokens (−32 %); every task run
passed (20/20 each, scroll fixed). Executor checks are `n/a` against this baseline (it predates
the profiles). `read_text` had one `observation_changed` failure in 20 (not a gated check).

### Gate before merging the build-out (main 7d92921)

Main 7f4529b and the trunk were benched alternately on the same Mac (load 3–5), two rounds of
10 repetitions each, on trunk 02e8804 and again on 7d92921 (`artifacts/bench-ab2-*`,
`artifacts/bench-ab3-*`). Pooled p50 over 40 samples per build:

| Scenario | main 7f4529b | trunk | Tokens, Claude Code |
| --- | --- | --- | --- |
| click | 313.6 ms | 124.4 ms | |
| observe, default | 49.9 ms | 50.9 ms | |
| observe, limit 10 | 52.5 ms | 55.9 ms | 847 → 450 |
| observe with screenshot | 299.0 ms | 292.3 ms | |
| screenshot | 147.4 ms | 157.0 ms | 2,443 → 1,654 |

Two checks stay over the 5 % allowance in most pairings: screenshot (about +10 ms) and observe
with limit 10 (about +3 ms). Both come from the token cuts: the screenshot is downscaled before
encoding (−32 % tokens) and the observation uses the compact format (−47 %). Reading 400–800
fewer tokens per call costs the model more than those milliseconds, so both were accepted for the
merge. Every other check passes, including the `js` cell's untrusted-data flag (4 tokens, 11 in
Executor's whole-result view), which the gate allows explicitly. Against the recorded 7f4529b
result instead, the same trunk fails observe and screenshot by 8–56 ms, because main itself now
measures that much slower. All 34 suites passed on 7d92921.

## E2E suite budget

The suites run in the test VM (`bun scripts/vm-e2e.ts run mcu-macos-27 <suite>...`, foreground
mode). The matrix of gate-a5787ea (main a8d9e98 plus the round 3 fixes) took 1512 s for 43
suites; the slowest were native-actions 178 s, chromium-input 143 s, batch 106 s, gateway 70 s,
waits 66 s, marks 60 s, ax-actions 55 s, lease-video 51 s and browser-features 49 s.

### Rules, written before the changes

1. **No fixed sleep before a state read.** Wait for the condition with a timeout: the fixture's
   acknowledgement (a command file it deleted, a fresh state write), a process that exited, the
   worker's own status (the focus guard's `agentCausal`), the window that went on or off screen.
2. **A quiet period stays a sleep, sized to what it proves.** Only time shows that something did
   not happen (a batch step after a cancelled wait, keys after a refusal). Size it from the event
   it must outlast (the wait step's end plus a margin), not a round number.
3. **A real timer stays.** lifecycle waits 31 s because the installed worker's cursor idle limit
   is 30 s and that worker has no test override; the Qt re-check waits 2 s for the worker's own
   2 s cache.
4. **No coverage lost.** A case that runs twice moves to the run where it belongs, and the other
   run says why it skips it in its steps.
5. **Flaky means a wrong assertion or a race.** Fix the assertion (what it should really
   measure) or await the condition; never retry.

### First pass (branch claude/e2e-speed)

| Suite | Change | Before (s) | After (s) |
| --- | --- | --- | --- |
| native-actions | fixture commands await the fixture's acknowledgement (36 calls, 350 ms each before); a killed worker is followed by its exit and a new pid (2 × 4.2 s before); page script results are awaited; the drag path tolerates one coalesced sample (failed in the VM) | 178 (failed) | 157 |
| native-daemon | (reversed after the review, below) skips the blocks the stdio run covers: foreground activation, the full-screen Space and the forced-inversion scroll (which starts its own stdio server); the tool round trips, images and refusals still go over the socket | 38 | 14 |
| native | the full-screen Space waits follow the fixture window's on-screen state (3 s and 2 s before) | 43 | 34 |
| batch | the cancellation cases interrupt a 1.5 s wait step and wait only past its end (2 × 4.5 s before) | 106 | 93 |
| agent-desk | the causal-window waits read the focus guard's status (2 × 3.5 s before); "no user window moved" compares origins (narrowed to a resize under 2 % after the review, below) | 14 (failed once) | 16 |
| lease-video | one 3 s recording per engine (2 × 5 s before), upper bound the measured wall time | 51 (failed once) | 51 |
| ocr | the model warm-up retry polls every second (5 s before) | 12 | 15 |
| setup-ui-preview | compiles again (stubs for `ScreenAccessRestart`, `AutomationPrompt`, `ProtectedSystemUI`, `BlockerSummary`); since the gate of eadeafa broke it again (`FrontApp`), its swiftc arguments live in `e2e/setup-preview-sources.ts` and `bun run check` typechecks that build (`scripts/check-setup-preview.ts`, about 7 s) | 2 (did not compile) | 78 (73 checks pass) |

Second pass:

| Suite | Change | Before (s) | After (s) |
| --- | --- | --- | --- |
| chromium-input | (widened after the review, below) of the explicit-route rows only the button click runs by default (it keeps the "no test app came to the front" check for every route an agent can name with `pointerRoute`); the other actions measure delivery, which nothing asserts, and run with `MACOS_COMPUTER_USE_E2E_ROUTE_MATRIX=1` (91 of 150 rows skipped, 52 pass) | 143 | 67 |
| waits | the cancellation cases wait until the worker lists the wait (five 0.7-0.8 s pauses before) | 66 | 62 |
| browser-features | the duration-cap trace waits for its own status; the perf page appends "Perf work done" after its layout shift and slow request, and the trace waits for it (the Busy button alone came too early and lost the layout shift in the VM) | 49 (failed) | 47 |
| marks | the occluded Electron window waits for the page's visibilityState | 60 (failed) | 31 (fails as before: "at least 90 % of drawn controls marked exactly once", a VM rendering result unrelated to timing) |

Without setup-ui-preview (which did not compile before and now runs its 73 checks in 78 s), the
touched suites went from 760 s to 587 s (-23 %), and the matrix from 1512 s to about 1415 s
(-6 %, with setup-ui-preview's 78 s now counted). Every touched suite passes except marks, which
fails its marks-quality check as on main.

After the review of 62f1fb3 (before = the gate of 62f1fb3; the totals above are from before it):

| Suite | Change | Before (s) |
| --- | --- | --- |
| native-daemon | runs foreground activation, the turn cleanup and the full-screen Space again: the daemon is the production worker (the default, and the CLI's), launched by LaunchServices, which macOS 14+ activation rules tell apart from a spawned child | 14 |
| native | skips those blocks (native-daemon covers them) and keeps the forced-inversion scroll, which starts its own stdio server | 32 |
| chromium-input | every background and occluded row runs by default, all actions on every explicit route: the "no test app came to the front" check applies to them, and any of them may raise its app (a ⌘-click on a link does). Only explicit-route rows with the app already in front, which assert nothing, wait for `MACOS_COMPUTER_USE_E2E_ROUTE_MATRIX=1` | 65 |
| agent-desk | a window that kept its origin counts as unmoved only when width and height changed by under 2 % (the Terminal snap was 1.6 %); the causal window must close 2.5-4 s after the action (3.0 s measured) | 13, guard 16 |
| waits | each cancellation case starts its wait once the worker lists no active wait (an earlier case's wait can deregister up to 3 s after its reply), then waits until the new one is listed | 61 |
| batch | the read after a cancelled wait comes 1 s past the wait's end (0.7 s before): an uncancelled next step needs the light effect check and the click, and batch steps take no settle | 96 |

`bun run e2e` is the stdio run (native): with foreground on, its foreground block and the
full-screen Space are skipped, and `bun run e2e:native` (the daemon run, native-daemon) runs them.

What a 40 % cut still needs, by size (not done in this pass):

- **native-actions (157 s):** the substitution matrix types 30 times (5 fields × 3 routes × 2) and
  waits 0.7 s each for asynchronous substitutions; the readback could wait on the fixture's text
  settling instead.
- **Fixture compiles:** 32 suites compile about 55 Swift fixtures and helpers on every run (0.5-0.9 s
  each on the host, more in the VM); a cache keyed by source and flags outside the synced
  checkout (the guest's `~/Library/Caches`) would save about a minute.
- **gateway (70 s), ax-actions (55 s), activity (43 s), workflows (42 s), perception (39 s),
  blockers (37 s):** not profiled yet; their result files record no per-case times. Per-case
  timings in every suite's result would show where they go.
- **lifecycle (41 s):** 31 s is the installed worker's 30 s cursor idle limit, a real timer.

Flaky in the VM, made deterministic:

- agent-desk "no user window moved when the desk attached": the window was the VM's own
  Terminal, which snapped its width to whole columns (877 → 863 pt, 1.6 %, same origin) when
  the display list changed. A window that kept its origin and changed width and height by under
  2 % is reported as a note; any other change fails.
- lease-video "auto: playable mp4 with the expected duration": the recording spans the start and
  stop requests, which were slow in the VM (8.6 s against a 6.5 s bound). The upper bound is now
  the measured wall time from the start request to the stop answer.
- native-actions "drag follows a multi-point path" and batch "steps run the single tools'
  native-action checks": AppKit coalesced the drag sample at a corner in foreground mode. A sample
  within one interpolation step of the corner counts; a path that cut the corner is far more
  than a step away.

Removed cases: none yet. The literal `true` checks in agent-desk and ocr sit in branches whose
condition is the test, so they can fail.
