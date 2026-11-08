# Benchmark spend ledger and task exclusions

The paid benchmark authorization is **$25 in total** across families, comparisons and retries
([release gates](../SIMPLICITY-FIRST-RELEASE-GATES.md)). This page owns how that total is enforced
and how a task the image cannot pass is left out. See [the runner](evaluation-runner.md) for the
per-call reservation and per-run caps.

## Failure inventory (written before implementation)

Spending:

1. A second `vm bench` command starts with a fresh `--max-usd`, so two commands can spend $50.
2. A new `--out` directory ignores another run's unresolved request and spends again.
3. A retired worktree or a deleted run directory takes its spending record with it.
4. A missing or unreadable ledger is read as $0 and authorizes a paid call.
5. `--max-usd` larger than the remaining balance is honored.
6. Infrastructure retries and resumes are debited to the run but not to the total.
7. A process dying mid-request leaves the total looking settled.
8. A resumed run from before the ledger existed is not counted.
9. A hand-edited or corrupt cap raises the authorization without anyone deciding to.
10. A test redirects the production ledger, or a fixture writes real-looking spend into it.

Exclusions:

11. A task the image cannot pass burns paid episodes and depresses the score.
12. A task is dropped from the denominator with no trace in the results.
13. An exclusion outlives its task: upstream renames an ID and the entry silently does nothing,
    so the task it meant to exclude runs and spends.
14. An explicit `--tasks` selection of an excluded task is quietly ignored.
15. Reversing the decision needs code changes or leaves a stale report behind.

## Spend ledger

`/Volumes/iulianT7/mcu-vm/benchmark-spend-ledger.json` is the one ledger. It sits next to the VM on
the SSD, outside every checkout and cache, so retiring a worktree cannot lose it (3). It holds the
reconciled prior spend plus one entry per run directory, keyed by absolute path.

| Rule | Behavior |
| --- | --- |
| Missing or invalid (4, 9) | No paid run starts. A cap other than the $25 in `eval/lib/spend.ts` is invalid. |
| Any unresolved run (2, 7) | No paid run starts, in any directory. |
| Effective cap (1, 5) | The smaller of `--max-usd` and $25 minus the prior spend and all other runs. |
| Before a request (7) | The reservation is written to this ledger first, then to the run's `spend-state.json`. |
| After a request (6) | The run's state is written first, then this ledger, so a failure stays unresolved. |
| Resume (6, 8) | Same entry. A run's own earlier spending is recorded when it is opened. |
| Test path (10) | `MACOS_COMPUTER_USE_BENCHMARK_LEDGER` is refused outside the guest E2E environment. |

The VM workflow lease already allows only one benchmark at a time, so the ledger has no lock of
its own. `--no-agent` and mock runs make no model request and do not touch it. External CLI
agent-smoke stays outside this budget, as [the release harness](rust-release-harness.md) states.

```sh
bun eval/runner.ts spend     # exit 1 when missing, invalid or unresolved
bun eval/runner.ts spend --init --reconciled-usd 0 --note "what was checked"
```

`--init` refuses to replace an existing ledger. Creating it is the reconciliation step: state the
prior spending that was actually established. To clear an unresolved run, establish its real cost
from provider billing and correct that run's entry and its `spend-state.json` by hand. No command
infers $0, because an unconfirmed response may have been billed.

Each run receipt (`run-result.json`) records the ledger path, the other runs' total and the
effective cap. `--max-usd` stays as requested, so the batch check still matches.

## Task exclusions

`eval/excluded-tasks.json` lists tasks the current image cannot pass, with the family, reason and
how to restore them (11). Each is left out of `run`, and the run's `plan.json`, `summary.md` and
`run-result.json` name it with its reason (12). OSWorld grader defects from
`eval/osworld/unsupported.json` are reported the same way.

An entry matching no task in its family stops the run before any spending (13). Asking for an
excluded task with `--tasks` is an error, not an empty result (14). To reverse a decision, restore
what the task needs and delete its entry (15). Nothing else changes.

```sh
bun eval/runner.ts tasks --suite macarena   # no VM, no model: what runs and what is left out
```

### Current exclusion: Xcode task `3c1ab04a`

**Confirmed on 2026-11-08.** The exclusion stays. Restoring Xcode would add 12 GB to the guest and
require a new benchmark baseline capture, which breaks comparability, all for one task. Xcode 16.4
was left out of `mcu-macos-27` to save 12 GB. The bundle is still in
`/Volumes/iulianT7/mcu-vm/macos15-benchmark-environment/`. Restoring it means importing that bundle,
checking the guest's free disk space and app inventory, then deleting the entry.
