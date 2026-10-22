# Evaluation: Call benchmark (`e2e/bench.ts`)

> Execution policy: [one reusable VM per version](reusable-vm.md). UI tests, fixtures,
> benchmarks and performance gates run only in guests. Older host/UTM examples are historical.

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
