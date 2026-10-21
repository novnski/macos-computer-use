# Offline benchmark iteration control (RM-085)

`eval/iteration.ts` prepares and checkpoints the benchmark loop without operating a VM,
starting a worker, calling a model, loading a credential or executing a command. It consumes
the `report.json` written by `eval/report.ts`. The existing operator scripts remain the
live execution boundary described in AGENTS.md. No merge or push decision is automated.

This implements the preparation, analysis and resume tooling for RM-085. It does **not**
establish its live gate: scored smoke/full rounds, measured product fixes, the final live
comparison, clean lab shutdown and key deletion/revocation still require the orchestrator.

## Failure contracts

1. An existing plan or analysis bundle cannot be overwritten. A plan carries a digest of
   its complete contents, including task selection, baseline bytes, budgets and commands.
   Changed baseline bytes, wrong round names, unknown tasks, duplicate results, changed
   plan digests and incompatible resume state fail before a checkpoint.
2. The task catalog is an explicit immutable input, not a live query. Full rounds select
   the entire catalog and require the upstream delay scale of 1. Smoke selects named
   target tasks and up to ten prior-pass canaries, sorted by `family/task`. Selection is
   reproducible; a small catalog may have fewer canaries. Smoke cannot establish plateau.
3. Correlation needs both `family/task` and a nonempty request ID. Only an explicit
   terminal error supplies a cause. Recovered errors, a failed grader and model wording
   alone leave `needs_review`. Conflicting terminal layers also require review. The
   controller does not infer that a refusal is a product defect.
4. Runner/infrastructure rows remain in raw scores and spend. They are excluded from
   valid scores and paired comparisons, with a recommendation to stop and inspect.
   Unreachable tasks are reported separately. Partial grader credit is not a pass.
5. A partial run cannot establish plateau. Comparable full rounds need matching protocol,
   catalog, selected tasks, valid denominators and explicit plan provenance, plus measured
   iteration latency. A plateau is an operator-review candidate, not statistical proof.
6. Watcher parsing commits only complete lines. Each source has a byte cursor and a hash
   of its consumed prefix; truncated or rewritten logs fail rather than silently skip.
   Problem/stall events latch attention. Nothing kills a process automatically.
7. State updates hold a per-state directory lock and use an atomic rename. A lock left by
   an interrupted process is not stolen; inspect its `owner.json` and process before
   removing it. An interruption during bundle writes can be resumed idempotently with
   identical inputs and the same output directory. Changed inputs need a new directory.

## Create an immutable round plan

Save a request using actual catalog IDs and the exact build SHA. `environment` identifies
the image, grader revision and lab setup; include any additional experimental settings in
`protocol` (model settings, tool profile, harness revision and so on). Its canonical hash
is the comparison boundary. A code change belongs in `commit`, outside that boundary.
Never put an API key, token or secret in these inputs or command arguments.

```json
{
  "round": "smoke-4",
  "mode": "smoke",
  "commit": "0123456789012345678901234567890123456789",
  "protocol": {
    "model": "claude-sonnet-5-5",
    "environment": "osworld-golden-and-graders-revision",
    "delayScale": 0.3,
    "toolProfile": "core",
    "maxSteps": 15
  },
  "catalog": [
    { "family": "macarena", "task": "real-upstream-id", "verificationSuite": "native-actions" }
  ],
  "targets": ["macarena/real-upstream-id"],
  "canaries": 10,
  "limits": { "maxRounds": 8, "maxCostUsd": 100, "maxElapsedMs": 28800000 },
  "plateau": { "rounds": 3, "minScoreGain": 0.01, "minLatencyGain": 0.02 },
  "commands": [
    { "name": "round", "argv": ["/explicit/path/to/ops/lab-round.sh", "smoke-4", "--smoke", "/explicit/path/to/ids.txt"] }
  ]
}
```

```sh
bun eval/iteration.ts plan --input request.json --previous prior/report.json --out smoke-4/plan.json
bun eval/iteration.ts commands --plan smoke-4/plan.json
```

`commands` prints `dryRun: true` and the exact supplied argv as data. It does not supply
defaults, resolve an ops path, create an IDs file, invoke a shell or run that argv. The
operator must review that its task file and live invocation match the plan's `tasks`.
The plan digest must be included as `planDigest` on the resulting report **only after**
the operator has checked run/build/task provenance. It is an operator assertion, not a
signature from the VM. Existing legacy reports work but show unverified provenance and
cannot establish plateau. Digests detect accidental changes, not malicious tampering.

## Analyze, compare and resume

```sh
bun eval/iteration.ts analyze --plan smoke-4/plan.json --report smoke-4/report.json \
  --traces smoke-4/normalized-traces.jsonl --state smoke-4/state.json --out smoke-4/analysis-1 \
  --elapsed-ms 1800000 --history prior/analysis.json
bun eval/iteration.ts status --plan smoke-4/plan.json --state smoke-4/state.json
bun eval/iteration.ts events --plan smoke-4/plan.json --state smoke-4/state.json --log smoke-4/watch.log
```

Supply repeated `--history` arguments in chronological order for earlier **analysis.json**
files, not reports. Source references retain file paths and SHA-256s. Duplicate history
rounds or changed analysis digests fail. The plan pins its optional prior report by path
and byte hash. Task-level comparisons use the intersection of observed valid reachable
tasks; missing and additional tasks are listed. A prior analysis must establish matching
mode/protocol and provenance before the comparison is marked comparable. Otherwise it
is explicitly descriptive, including legacy report comparisons.

`--elapsed-ms` records this round's elapsed time, and `iterationLatencyMs` on the report
records the measured fix-to-verdict latency. Tool-call duration is not a substitute for
that measurement. Missing latency disables plateau. Missing elapsed time is recorded as
zero; therefore the elapsed budget can only account for supplied measurements. Spend
comes from report rows and includes invalid and failed tasks. Supply complete cost and
elapsed measurements to use the corresponding budget recommendations.

Each output bundle contains `analysis.json`, `dashboard.md`, `issues.json`, `issues.md`
and `manifest.json` with SHA-256s of every artifact. Issues are drafts marked UNSENT,
grouped by classification/phase/code, with expected state, matching verification suites,
task IDs, episode paths, request IDs and trace references. No messages or tickets are sent.

Status `complete` means every planned task has an ingested result; it is not a passing
gate. Later partial reports may add results but cannot remove checkpointed tasks. Use a
new output directory for each changed report; repeating identical analysis is idempotent.
Attention is latched within a plan and is never silently cleared by a later event.

## Correlated trace input

An explicit adapter from runner/Rust traces may produce this normalized JSONL. It must
derive the task and request identities from actual episode correlation, preserve the
original artifact location, and mark `terminal` only when the error ends that attempt:

```json
{"family":"macarena","task":"real-upstream-id","requestId":"request-17","layer":"product","phase":"dispatch","code":"native_exception","status":"error","terminal":true,"expected":"Fixture contains the requested value","artifact":"episodes/real-upstream-id/worker-trace.jsonl:42","durationMs":18}
```

Allowed layers are `product`, `runner`, `infrastructure`, and `model`; status is `ok`
or `error`. Optional `expected` and `durationMs` enrich the evidence. Duration is not
used as end-to-end iteration latency. All trace records must correlate to a task in the
report. Without terminal normalized evidence, attribution stays `needs_review`; legacy
`infrastructure` report outcomes still invalidate the affected score and trigger attention.

The watcher parser accepts the existing `ops/watch.sh` event lines: `EVENT progress:`,
`EVENT problem:`, `EVENT runner exited:`, `EVENT stalled:`, and `EVENT heartbeat:`.
A runner-exit event alone does not prove success or failure. Inspect the report and exit
status; a problem or stall recommends stopping the relevant job explicitly.

## Plateau and final handoff

Budget limits cover the current analysis and every supplied history entry. Reaching any
round/spend/elapsed limit recommends stopping. Invalid infrastructure takes priority;
paired regressions recommend review. Plateau needs at least three consecutive complete,
provenance-attested full rounds from one protocol/catalog/task set with no invalid rows,
stable valid populations and no score improvement per suite above `minScoreGain` or
latency improvement above `minLatencyGain`. Thresholds are frozen in the plan. The
dashboard includes raw/valid denominators and descriptive Wilson 95% intervals; selected
tasks and repeated adaptive tuning do not support a statistical equivalence claim.

Before ending the live loop, the orchestrator still records its final comparison, stops
the exact labs/jobs it owns, verifies shutdown, deletes the key through the authorized
ops workflow, asks the user to revoke it and archives side sessions. This controller
does not claim those steps were performed or mark the RM-085 live gate complete.

## Verification

`e2e/benchmark-iteration.ts` drives the real CLI in subprocesses against a synthetic
15-task report/trace/watcher fixture. It refuses to run outside a test VM. It does not
launch the native fixture, worker, model or a supplied live command. The fixture covers
the failure contracts before implementation, including terminal/recovered attribution,
immutable plans/bundles, bad inputs, resumable watcher cursors, and full-round plateau.

```sh
bun run build
bun run check
bunx tsc -p eval --noEmit
bunx biome check eval/iteration.ts eval/lib/iteration.ts eval/lib/iteration-plan.ts
"$HOME/Library/Application Support/macos-computer-use/e2e-lock.sh" \
  bun scripts/vm-e2e.ts run mcu-macos-27 benchmark-iteration
```

The repeatable VM artifact is `artifacts/benchmark-iteration/result.json` and its Markdown
companion, copied into the VM exchange folder by `vm-e2e.ts`. It points to the retained
synthetic inputs and analysis bundles inside the guest. The original task assignment
permits static gates only: the synthetic VM E2E and live benchmarks remain unrun here.
