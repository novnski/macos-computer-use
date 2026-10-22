# Evaluation: OSWorld port (`--suite osworld-port`)

> Execution policy: [one reusable VM per version](reusable-vm.md). UI tests, fixtures,
> benchmarks and performance gates run only in guests. Older host/UTM examples are historical.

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
