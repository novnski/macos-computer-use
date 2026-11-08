# Rust migration completed-task ledger, part 2

Continues the append-only [completed-task ledger](completed-tasks.md), which reached the repository's
file-size limit. The same rules apply: completed rows move here only after implementation, host checks,
VM evidence, documentation, commit and push. Reopening work requires a new follow-up task or an explicit
status change in the canonical [task tracker](../RUST-MIGRATION-TASKS.md).

## Completed tasks

| ID | Status | Depends on | Completed work | Evidence / commit |
|---|---|---|---|---|
| RM-052 | complete | RM-051, RM-035 | Rust browser blocked-site normalization, live policy refresh and mutation refusal, including redirects refused before the request is sent, with the TypeScript host absent. | [Browser](../features/browser.md); PR #2 `03db46b7`, redirect fix `eee68115`; VM run `2026-11-07T11-11-36-282Z`; integrated full-matrix pass `2026-11-07T21-32-11-867Z`. |
| RM-043 | complete | RM-039, RM-040, RM-042 | Rust batch, waits and inline/saved workflows with per-step authority, deadlines, cancellation and repeatable artifacts on macOS 27. | Full matrix `c53a6a70` (`waits`, `workflows`, `rust-workflows`, `rust-saved-workflows`); `batch` 49/49 on `8158f5f5`; PRs #9, #19, #29. |
| RM-053 | complete | RM-051, RM-052 | Rust browser tab API, screenshots/AX, locators, DOM CUA, dialogs, downloads, history, redirects, retained-closure and target-stop coverage. | Full matrix `c53a6a70`: every browser suite passes and `retained-contracts` has 0 pending; PRs #7, #20, #21. |
