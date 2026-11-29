# Evaluation: Live MacArena runner (`eval/runner.ts`)

> Execution policy: [one reusable VM per version](reusable-vm.md). UI tests, fixtures,
> benchmarks and performance gates run only in guests. Older host/UTM examples are historical.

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
   the episode (`cost_cap`) and, for the run cap, the run; spend is restored on resume. Paid
   runs also draw on the one [$25 ledger](evaluation-spend-ledger.md) across all commands.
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
| Round reports | `./scripts/mcu-dev eval-report --round <name> --out <dir> [--previous <report.json>] <run dir>...`: per-suite and per-category scores (also on reachable tasks: tasks needing an app the image lacks are unreachable), outcomes (passed, said DONE but the check failed, said FAIL, out of steps, cost cap, infrastructure), tool errors in failed tasks grouped by `tool:code` with example tasks, newly passing and newly failing tasks against the previous round, and one entry per failed task with its errors, last words and artifact path. Writes report.md and report.json. |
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
