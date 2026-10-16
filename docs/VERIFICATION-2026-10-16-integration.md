# Native integration verification — 2026-10-16

> Recorded before the project was renamed from Desktop Use to macOS Computer Use. The names below
> (`desktop_*` tools, Desktop Use Worker, `dev.novnski.desktop-use.*`, `DESKTOP_USE_*`) are the names that were tested.

Ten feature branches were developed in parallel worktrees, reviewed and merged into
`main`, then verified together. The Mac: macOS 27.0.1 (26A434), Apple M3 Max,
built-in Retina display plus a 1920×1080 external display, with the user working
during every run (including a full-screen video and app switches).

All suites ran one at a time under `~/Library/Caches/desktop-use-mcp/e2e-suite.lock`,
from the staged signed test worker, with `DESKTOP_USE_E2E_FOREGROUND` unset. Steps
that would take the user's focus were recorded as skipped, never as passed.

## Results on the integrated tree

| Suite | Result | Artifact |
| --- | --- | --- |
| Native (stdio) | passed | `artifacts/e2e-2026-10-16T13-58-36-572Z` |
| Native (daemon, private socket) | passed | `artifacts/e2e-2026-10-16T13-51-07-860Z` |
| Runtime | passed | `artifacts/runtime-1792158676529` |
| Permissions | 42 passed, 2 blocked by design | `artifacts/permissions-2026-10-16T13-51-22-629Z` |
| System UI | 42 passed, 6 skipped | `artifacts/system-ui-2026-10-16T13-51-28-690Z` |
| OCR | 83 passed | `artifacts/ocr-2026-10-16T13-58-45-871Z` |
| AX actions | 60 passed | `artifacts/ax-actions-2026-10-16T13-51-45-861Z` |
| Waits | 26 passed | `artifacts/waits-1792158751908` |
| Blockers | 42 passed, 6 skipped | `artifacts/blockers-2026-10-16T13-53-14-255Z` |
| Topology | 141 checks passed | `artifacts/topology-2026-10-16T13-53-29-396Z` |
| Agent Desk (guard mode) | 11 passed, 4 skipped | `artifacts/agent-desk-guard-2026-10-16T13-53-56-671Z` |
| Lease and video | 32 passed, 3 skipped | `artifacts/lease-video-2026-10-16T13-54-08-072Z` |
| Chromium input | passed (21 run rows, 112 foreground rows skipped) | `artifacts/chromium-input-2026-10-16T13-54-33-318Z` |
| Coherence | passed | `artifacts/coherence-1792158933397` |
| Intervention | passed | `artifacts/intervention-1792158944722` |
| Gateway | passed, 42 records | `artifacts/gateway-1792158952763` |
| Surfaces (headless) | passed | `artifacts/surfaces-1792158978332` |
| Transfers (headless) | passed, 39 steps | `artifacts/transfers-1792158986126` |
| Browser | passed | `artifacts/browser-2026-10-16T13-56-47-332Z` |
| Paste, setup UI, target Stop | skipped as foreground-only | — |

Earlier per-branch evidence (including foreground runs made before the no-focus rule)
is listed in each [feature document](features/).

## Integration findings fixed during the merge

- **Shared socket.** `native.ts` read `DESKTOP_USE_SOCKET_PATH` once at import time. After
  `cua.ts` began importing `waits.ts`, suites that chose a private socket later connected to
  the user's shared control socket, where a staged test worker kept running after its bundle
  was replaced and returned empty Accessibility trees. The path is now read at call time, the
  daemon-mode native suite uses and stops a private socket, and staging first retires idle
  workers running the old staged build.
- **Focus guard and reads.** Waits, recordings and wrapped read-only calls are classified as
  reads, so the guard never undoes the user's own switch to an app the agent is only watching.
  A Space switch the agent was allowed to make is no longer reverted.
- **Status items under the default policy.** A select with no route falls back to the menu-free
  route; pressing a status item (which can open a popover or activate its app) is refused under
  `never`; Desktop Use's own item keeps its precise refusal.
- **User activity during runs.** Checks that the frontmost app is unchanged fail only when a
  test app takes the foreground; the user's own switches are recorded.

## Capture confirmation

Repeated "bypass the system private window picker" prompts came from short-lived test workers
in each worktree: replayd logged "user acknowledgement refused" because the asking process had
exited before the user answered. Suites now launch one staged worker, wait for a pending
confirmation before stopping it, and the worker defers its exit for up to five minutes. A
recheck from the staged worker at 13:01Z returned `ok` without a prompt.

## Not verified

- Foreground-only behavior on the final code: actual focus-guard reverts, foreground leases,
  formatted paste through a lease, status-menu Pause/Stop, full screen with `allowSpaceSwitch`.
  Foreground suites also need the user to switch the foreground policy from the menu bar.
- Agent Desk virtual-display normal and crash runs after the latest changes (they blink the
  screens once and are waiting for the user's agreement).
- macOS 14.2–26, Intel hardware, the x86_64 slice under Rosetta (not installed), Electron apps,
  real SecurityAgent/Gatekeeper dialogs, notification banner layout.
- The Persistent Content Capture entitlement request (needs the user's Apple developer account).
