# macOS Computer Use MCP

Independent macOS computer-use server. Never depend on Codex, ChatGPT, Luna,
their binaries, private sockets, credentials, or JavaScript packages at runtime.
Research artifacts stay outside the distributable implementation.

Use Bun, TypeScript, the official MCP SDK, and a Swift worker. Prefer public macOS APIs;
isolate any undocumented behavior with provenance and explicit runtime/E2E coverage.
Run `bun run build`, `bun run check`, and `bun run e2e` after changes.
Use end-to-end tests against the included native fixture; do not add unit tests.
UI verification requires Accessibility permission; report blocked verification honestly.
Do not replay actions after uncertain results. Observe again before deciding what to do.
Do not push, publish, or change another repository without authorization.

## Benchmark loop

The benchmarks (MacArena, the macOSWorld port, the OSWorld port) and every E2E suite run in
long-lived headless lab VMs, never on the user's Mac, and drive fixes to this repository. The aim
is minutes from a fix to its verdict. Read the section for your role. The bug log and the
current state ("Where it stands") are in `docs/BENCHMARK-2026-10-17.md`; the runner and the lab
are described in `docs/features/evaluation.md` ("Lab VMs").

### Roles

- **Orchestrator** (one session): runs the lab, triages results, sends issues, gates handovers,
  merges into main and pushes. It owns the VMs, the operator scripts and the API key. The user has
  authorized it to merge gated branches into main and push main. It watches every long job with
  `ops/watch.sh` in the background and reports a status line on each event without being asked;
  when something looks wrong (infrastructure results, stalls, a gate failing on the candidate's
  own suites) it stops that job at once and deals with it.
- **Fixer** (one session, started by the orchestrator in its own worktree from main): changes the
  product code. Other side sessions, such as a new suite port, follow the fixer's rules.
- **Reviewer** (one fresh read-only session per handover): reviews the handover's diff with the
  code-review skill and sends verified findings to the fixer and the orchestrator.
- Talk only through session messages: the orchestrator sends with `SendMessage` to the session's
  `local_…` id; a side session replies to its parent the same way. The app notifies the
  orchestrator when a side session ends a turn. Never poll, and check the branch and diff before
  trusting a report.

### Places

- Lab VMs (Tart, headless, on the SSD through `~/.tart`). Apple allows two macOS guests at once:
  - `mcu-macos-27` and `mcu-macos-27b`: the test VMs. Every E2E suite runs in them through
    `scripts/vm-e2e.ts` (Tart's guest agent, no guest network needed); their exchange folders are
    `~/Library/Caches/mcu-vm/<vm>/out/<stamp>/` (one log per suite, `summary.json`). The shared
    E2E lock guards `mcu-macos-27`; `gate.sh` also uses `mcu-macos-27b` (its own lock) when a
    guest slot is free, and `lab-round.sh` stops it when a lab needs the slot.
  - `mcu-macarena` (MacArena image, SSH 127.0.0.1:2201) and `mcu-osworld` (OSWorld image for
    the macOSWorld and OSWorld ports, SSH 127.0.0.1:2202): the benchmark labs. Each runs every task
    of a run one after another (`run --lab <name>`), as upstream does. `bun eval/runner.ts lab
    up|down|sync|status` runs them; `lab sync` copies the current build in seconds and keeps the
    grants (the worker's signature is stable). `*-golden` are their pristine copies.
  - Networking is gvproxy's userspace stack (`eval/lab/tart-net.py`, `~/.local/bin/gvproxy`), so
    the user's VPN stays on: never ask the user to turn it off. UTM, `utmctl`, `round.sh` and
    `verify.sh` are retired.
- Operator scripts: `~/Library/Application Support/macos-computer-use/eval/ops` (`ops/` below).
  - `gate.sh <branch> [--since <gated sha>]`: the merge gate in the test VMs: checks, then the
    suites the candidate touches (fail fast), then every other suite, split over both test VMs by
    measured time. A failure is rerun, then run on main: flaky, shared or a regression.
    `--since` gates a follow-up commit: only its touched suites, the core suites and the earlier
    run's regressions.
  - `merge.sh <branch>`: merges a gated branch and pushes.
  - `lab-round.sh <name> [--smoke <ids file>] [--suites …] [--one-slot]`: a round in the labs.
  - `watch.sh <log> <count>`: exits on progress, an infrastructure result, an error or a stall.
  - `vmssh <port>`: SSH into a lab. `episode_digest.py`: compact digests of failed episodes.
- Round reports: `~/Library/Application Support/macos-computer-use/eval/rounds/<name>/`
  (`report.md`, `report.json` for the next comparison, `round.log`).
- Runner checkout: `.claude/worktrees/eval-runner`, detached at main. `lab-round.sh` moves it to
  main; never edit there. Episode artifacts are in its `artifacts/macarena-run-*/episodes/<task>/`.
- Verify checkout: `.claude/worktrees/verify`, managed by `gate.sh`.
- API key: `ops/secrets/anthropic-key` (mode 600). Never print it, copy it or commit it.

### The cycle (orchestrator)

1. **Keep the labs up.** `bun eval/runner.ts lab status`; `lab up <name>` for a stopped one.
   Nothing in the loop needs the user: no VPN change, no password, no approval.
2. **Run benchmarks continuously.** After every merge: `lab sync`, then a smoke round
   (`lab-round.sh smoke-<n> --smoke <ids>`: the tasks the merged fixes target plus about ten
   canaries that passed before; about 30 minutes). Full rounds (`lab-round.sh round-<n>`) run
   when nothing else needs the slots, for example overnight. Start `watch.sh` on every run log.
3. **Triage while it runs.** On each watcher event read the new failures (transcript, tool calls)
   and class them: product (to the fixer), runner or infrastructure (fix it yourself), model or
   prompt (`eval/lib/agent.ts`), unreachable (counted). Record new bugs as numbered items in the
   BENCHMARK doc and send product issues to the fixer as soon as you have a few; never hold them
   until the round ends. For each: what happened (task id, episode path), what should happen, and
   which suite should cover it.
4. **On a handover**, at once and in parallel: start a reviewer session on the diff, and run
   `ops/gate.sh <branch>` in the background with a watcher. The candidate's own suites answer in
   minutes; send failures (suite, log path, failing line) and review findings straight back.
5. **Merge** when the gate passes and the review has no unresolved serious finding:
   `ops/merge.sh <branch>`, then tell the fixer the new main. Your own changes go the same way.
   Never merge anything ungated, and never force-push.
6. **Finish** when the scores stop improving or the user says so: update the results dashboard,
   delete `ops/secrets/anthropic-key` and tell the user to revoke the key, archive side sessions.

### Starting a new orchestrator

Paste this into a fresh session in this repository:

```text
You are the orchestrator of the benchmark loop. Read "Benchmark loop" in AGENTS.md and
"Where it stands" in docs/BENCHMARK-2026-10-17.md, then continue from the next steps listed
there:
1. Bring the labs up (bun eval/runner.ts lab status / lab up). If there is no fixer session,
   start one (fresh context, its own worktree from main) with the fixer rules from AGENTS.md in
   its brief, and send it the open issues.
2. On every handover, start a reviewer session and run ops/gate.sh with a watcher at once;
   merge with ops/merge.sh when both are clean, so main gets each fix and is pushed right away.
3. After each merge, sync the labs and run a smoke round (ops/lab-round.sh --smoke) with
   ops/watch.sh on its logs; triage failures as they arrive and send issues to the fixer.
   Run full rounds when the slots are free.
4. Repeat until I say stop.
Report a short status line on every watcher event without waiting to be asked: progress,
scores against the previous run, what the fixer and reviewer are doing, what merged. Stop and
fix anything that looks wrong. Never ask me to approve anything inside the VMs or to turn my
VPN off, never type passwords, never run tests on my Mac.
```

### Pausing

When the user pauses, follow these steps:

1. Stop every runner and gate (`pkill -f "runner.ts run"`, then the gate's process), and bring
   the labs down (`bun eval/runner.ts lab down`, `bun scripts/vm-e2e.ts stop mcu-macos-27`).
2. Ask each side session to commit its work, even as WIP, and reply with its head SHA.
3. Push those branches.
4. Rewrite "Where it stands" in the BENCHMARK doc: the rounds table, the branches, the machine
   state and the next steps.
5. Merge and push that.

To resume, read that section and continue from its next steps.

### Fixer rules

- Work only in your worktree, on your branch. Start from main, and merge origin/main when the
  orchestrator says main moved.
- Run `bun run build`, `bun run check` and `bunx tsc -p eval --noEmit`, then the suites your
  change touches, in the test VM only and through the shared lock:
  `"$HOME/Library/Application Support/macos-computer-use/e2e-lock.sh" bun scripts/vm-e2e.ts run mcu-macos-27 <suite>...`
  Never run an E2E suite, a bench or a fixture on the host.
- Don't touch the lab VMs' configuration, Tart, `eval/vendor`, the eval-runner or verify
  checkouts, or the ops scripts.
- Don't merge to main or push.
- Each fix gets E2E coverage in the matching suite against the native fixture (no unit tests),
  and updated docs under `docs/features/`. A test must fail without the fix; no sleeps where a
  condition can be awaited. Keep tokens and latency inside the speed gate
  (`docs/features/evaluation.md`, "Performance gate"). An item that shouldn't change is explained
  in the BENCHMARK doc instead.
- **Handover**: commit, then message the orchestrator (your parent session) with:
  - the head SHA;
  - one line per item: what changed, which suite covers it, and that suite's pass line from the
    test VM;
  - anything left open.
  Answer the reviewer's findings in the next commit. Never commit to a branch the orchestrator
  is gating: start the next work on a new branch, and keep non-blocking notes for the next batch.

### Rules for every session

- Never type a password into a macOS dialog, and never ask the user to approve anything in a VM.
  Guests get their permissions offline (TCC written into stopped images, or in the guest's own
  database where SIP is off) and passwordless sudo.
- Never take the user's focus, run UI tests or trigger permission prompts on the host. Never
  change host system, security or TCC settings, or the user's VPN settings, and never ask the
  user to turn the VPN off. Never run `install:local`.
- Every Chrome launch needs `--use-mock-keychain --password-store=basic`.
- Never start UTM. Leave no VM running that the loop does not use.
- In zsh, use `/usr/bin/log`, because the builtin `log` shadows it. Upload large files to guests
  through stdin, because of SSH's 256 KB packet limit.
