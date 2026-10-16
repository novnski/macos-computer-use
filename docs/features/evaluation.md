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
   it includes; whether a client forwards both is the client's choice.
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
    their requirements or imports their Python on the host.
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
