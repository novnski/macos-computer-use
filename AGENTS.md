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

The benchmarks (MacArena, the macOSWorld port, the OSWorld port) run in UTM guests and drive
fixes to this repository in strict rounds. Read the section for your role. The bug log and the
current state ("Where it stands") are in `docs/BENCHMARK-2026-10-17.md`; the runner is described
in `docs/features/evaluation.md`.

### Roles

- **Orchestrator** (one session): runs rounds, reads reports, sends issues, verifies handovers,
  merges into main and pushes. It owns the VMs, the operator scripts and the API key. The user has
  authorized it to merge verified branches into main and push main.
- **Fixer** (one session, started by the orchestrator in its own worktree from main): changes the
  product code. Other side sessions, such as a new suite port, follow the fixer's rules.
- Talk only through session messages: the orchestrator sends with `SendMessage` to the session's
  `local_…` id; a side session replies to its parent the same way. The app notifies the
  orchestrator when a side session ends a turn. Never poll, and check the branch and diff before
  trusting a report.

### Places

- Operator scripts: `~/Library/Application Support/macos-computer-use/eval/ops` (`ops/` below).
  - `round.sh <n>`: one round, start to end.
  - `stop.sh [--all]`: stops everything and deletes episode clones.
  - `verify.sh <branch>`: checks a handover.
  - `merge.sh <branch>`: merges a verified branch and pushes.
  - `heartbeat.sh [seconds]`: one status line, plus VM screenshots in `ops/heartbeat/`.
  - `host-dialog-watch.js`: logs host security dialogs; run it as
    `osascript -l JavaScript ops/host-dialog-watch.js >> ops/host-dialogs.log`.
  - `episode_digest.py`: compact digests of failed episodes.
- Round reports: `~/Library/Application Support/macos-computer-use/eval/rounds/round-<n>/`
  (`report.md`, `report.json` for the next round's comparison, and `round.log`).
- Runner checkout: `.claude/worktrees/eval-runner`, detached at main. `round.sh` moves it to main;
  never edit there. Episode artifacts are in its `artifacts/macarena-run-*/episodes/<task>/`
  (`summary.json`, `transcript.jsonl`, `tool-calls.jsonl`, screenshots); older sessions'
  artifacts are under `artifacts/archive/`.
- Verify checkout: `.claude/worktrees/verify`, managed by `verify.sh`.
- VMs: only on the SSD, `/Volumes/iulianT7/macos-computer-use/vms`. `macarena-src` and
  `osworld-src` are the sources, `MacArena` and `osworld` the pristine downloads (keep all four).
  `*-mcu-base` are rebuilt every round. `mcu-ep-*` are episode clones and never outlive a round.
- API key: `ops/secrets/anthropic-key` (mode 600). Never print it, copy it or commit it.

### The cycle (orchestrator)

1. **Start a round** only when nothing runs (`stop.sh` reports "processes left: none") and every
   fix for the last round is merged. Check that the SSD is mounted and the VPN kill switch is off
   (the runner's preflight waits while it is on). Then start, in the background, `ops/round.sh <n>`
   (log: `ops/round<n>.log`), `ops/heartbeat.sh 300` and the host dialog watcher. `round.sh`
   rebuilds the bases from the sources on the current main, so every round starts fresh.
2. **During the round**, read each heartbeat line.
   - Check the VM screenshots for pop-ups.
   - Check for new host dialogs and stray UTM windows.
   - A round runs on one build and one prompt from start to end: never restart it because fixes
     are coming.
   - Change the runner mid-round only to fix infrastructure that blocks it.
   - Collect issues while it runs, then send them at the end.
3. **End of the round**: `round.sh` writes the report, deletes the clones and quits UTM. Then run
   `ops/stop.sh --all` and confirm that the VM folder holds only the sources, the pristine
   downloads and the two bases, and that no UTM window is open.
4. **Understand the failures**, starting from `report.md`: the scores, the outcomes, the tool
   errors and the newly failing tasks. For each failure, read the episode's transcript and tool
   calls and put it in one class:
   - **product**: a server or worker bug. It goes to the fixer.
   - **runner or infrastructure**: the orchestrator fixes it itself, between rounds.
   - **model or prompt**: change `eval/lib/agent.ts` between rounds only.
   - **unreachable**: the app is missing from the image. Counted, not fixed.

   Record each new bug as a numbered item in the BENCHMARK doc.
5. **Send the issues** to the fixer in one numbered message. For each issue, give:
   - what happened, with the task id and the episode path;
   - what should happen instead;
   - which E2E suite should cover it.

   Ask for the handover described below. If no fixer session exists, start one (fresh context,
   its own worktree from main) and send the fixer rules below in its brief.
6. **Wait for the fixes.** Don't poll. Answer the fixer's questions. Meanwhile, work on runner and
   report changes on your own branch.
7. **Verify each handover** with `ops/verify.sh <branch>` in the background (about an hour when
   product code changed; it drives the screen, so never run it during a round).
   - **FAIL**: send the fixer the exact failing suites, their log paths and the gate lines.
   - **PASS**: run `ops/merge.sh <branch>`, which merges into main, rebuilds, checks and pushes.
     Then tell the fixer the new main and ask it to merge origin/main.
8. **Merge regularly.** Merge each verified handover as soon as it passes, and push right away;
   main always builds and passes. Your own changes go the same way: commit on your branch, then
   `verify.sh` (eval/docs-only changes need only the checks), then `merge.sh`. Never merge
   anything unverified, and never force-push.
9. **Next round**: once the round's issues are fixed and merged, or deferred with a reason in the
   doc, run `round.sh <n+1>`. Its report compares with the previous round.
10. **Finish** when the scores stop improving or the user says so.
    - Update the results dashboard artifact.
    - Delete `ops/secrets/anthropic-key` and tell the user to revoke the key.
    - Archive the side sessions once their branches are merged.

### Starting a new orchestrator

Paste this into a fresh session in this repository:

```text
You are the orchestrator of the benchmark loop. Read "Benchmark loop" in AGENTS.md and
"Where it stands" in docs/BENCHMARK-2026-10-17.md, then continue from the next steps listed
there:
1. If there is no fixer session, start one (fresh context, its own worktree from main) with
   the fixer rules from AGENTS.md in its brief, and send it the last round's issues.
2. Verify and merge every handover as it arrives (ops/verify.sh, then ops/merge.sh), so main
   gets each fix and is pushed right away.
3. When the round's fixes are in main, run the next round with ops/round.sh, plus the heartbeat
   and the dialog watcher. Read its report, record new bugs in the doc and send the issues to
   the fixer.
4. Repeat until I say stop.
Give me a short status line at each step: round progress, scores against the previous round,
what the fixer is doing, what merged. Never ask me to approve anything inside the VMs, never
type passwords, and leave no VM or UTM window open.
```

### Pausing

When the user pauses, follow these steps:

1. Run `ops/stop.sh --all`.
2. Ask each side session to commit its work, even as WIP, and reply with its head SHA.
3. Push those branches.
4. Rewrite "Where it stands" in the BENCHMARK doc: the rounds table, the branches, the machine
   state and the next steps.
5. Merge and push that.

To resume, read that section and continue from its next steps.

### Fixer rules

- Work only in your worktree, on your branch. Start from main, and merge origin/main when the
  orchestrator says main moved.
- Run only `bun run build`, `bun run check` and `bunx tsc -p eval --noEmit`. Don't run E2E
  suites or benches: the orchestrator runs them centrally, one at a time.
- Don't touch VMs, UTM, Tart, `eval/vendor`, the eval-runner or verify checkouts, or the ops
  scripts.
- Don't merge to main or push.
- Each fix gets E2E coverage in the matching suite against the native fixture (no unit tests),
  and updated docs under `docs/features/`. Keep tokens and latency inside the speed gate
  (`docs/features/evaluation.md`, "Performance gate"). An item that shouldn't change is explained
  in the BENCHMARK doc instead.
- **Handover**: commit, then message the orchestrator (your parent session) with:
  - the head SHA;
  - one line per item: what changed and which suite covers it;
  - anything left open.

### Rules for every session

- Never type a password into a macOS dialog, and never ask the user to approve anything in a VM.
  Guests get their permissions offline (TCC written into stopped images) and passwordless sudo.
- Never take the user's focus or trigger permission prompts on the host. Never change host
  system, security or TCC settings, or the user's VPN settings. Never run `install:local`.
- Every Chrome launch needs `--use-mock-keychain --password-store=basic`.
- Leave no VM, clone or UTM window behind. `utmctl` relaunches UTM when it isn't running, so call
  it only while UTM runs. Use `ops/stop.sh` rather than ad-hoc kills.
- In zsh, use `/usr/bin/log`, because the builtin `log` shadows it. Upload large files to guests
  through stdin, because of SSH's 256 KB packet limit.
