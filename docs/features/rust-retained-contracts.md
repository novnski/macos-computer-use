# Retained native contracts: failure inventory

Before implementation, the following failures must remain observable without replaying input:

- An invalid or mixed expectation must fail before consuming action authority.
- A referenced element must belong to the authorizing observation; secure values cannot be expected.
- A new-window expectation must compare against the window/sheet baseline from before dispatch.
- Wait change conditions need the same pre-dispatch baseline, including a condition that becomes true during input.
- Settling must honor its cap, stop/pause/intervention/deadline, and retain an explicit unknown result after incomplete reads.
- A screenshot failure after dispatch must remain a screenshot error, never trigger another action.
- An image and successor tree must be paired to the same app/window geometry before granting authority.
- Lease idle/timeout overrides must govern acquisition while retaining operator policy and restoring focus on all exits.
- Invalid modifiers must fail before dispatch; held modifiers must be released after uncertain delivery.
- Lock contention waiting must be bounded by both caller input-wait and request deadline.
- App names, bundle IDs and paths must resolve uniquely before launch; missing or ambiguous apps must dispatch nothing.
- All document paths/schemes must validate before opening any document. A timed-out LaunchServices request is never retried.
- Reopening an existing app must preserve its exact identity and background focus policy.
- Agent Desk must be enabled before launch and adopt only the exact launched process.

Verification is native E2E-only. The root session owns builds and reusable VM runs; this worktree never launches host fixtures, apps, prompts or VMs.

## Placement teardown fence

Cancellation is not settlement. A stopped or superseded placement watch remains registered
until its native action, focus and intervention scopes have actually dropped. Closing
watches count toward global background ownership and resource bounds. Session cleanup may
advance only after every generation is settled, and is woken by a post-drop notification
rather than polling. Thread-start failure must settle and notify without claiming activity.
