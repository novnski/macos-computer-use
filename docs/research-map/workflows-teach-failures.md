# Retained Rust workflow and teach failure inventory

Written before implementation. The VM lane must retain request/response JSON and workflow
files for each gate; native results remain unverified until those gates run.

1. Storage: invalid/traversal names, links, foreign owner, writable directory, executable
   exports, oversized or malformed JSON, secret defaults, undeclared parameters, duplicate
   step ids, concurrent exclusive saves, interrupted writes, cache writes after an edit.
2. Session recording: duplicate start, stopping without a recording, another session seeing
   or stopping a recording, refused action accidentally recorded, uncertain dispatch treated
   as success, unsupported operation silently lost, transient ids or secret values persisted,
   action values leaked into summaries, missing post-observation expectations, >500 steps,
   replay recording itself, session disconnect/turn end retaining a recorder.
3. Replay: missing/unknown/non-string parameters, secret input dispatch, stale cache, changed
   labels/identifiers/layout, duplicate matches, wrong window/focus/app, incomplete AX tree,
   target not yet present, failed expectation, modal/security refusal, action uncertainty,
   cancellation after dispatch, user intervention, Pause/Stop, uncertain action retry.
4. Batch: arbitrary EngineRequest injection, nested sequence deadlock, wrong-app authority,
   stale element ids in later steps, incomplete successors, empty/oversized sequence,
   timeout while waiting, capture or delay accidentally granting action authority.
5. Teach: malformed/offscreen/outside-window anchors, ambiguous windows/targets, stale ids,
   duplicate active panel, panel activation/focus theft, other-session answers, Exit running
   actions, Next double-dispatch, cancellation/Stop/disconnect leaking panels, capture errors.
6. Demonstration: no AX observer or process-scoped mouse tap, accidental key subscription,
   secure AX values read, worker-generated input recorded, events from another process,
   duplicate/coalesced values ordered incorrectly, unknown clicks discarded, app termination,
   timeout, Cancel saves, 500-event overflow, observer/tap/panel lifetime leaks.

Required VM E2E gates: retained Rust workflow storage/wire, record and parameterized replay
through direct tools and JS, workflow target recovery/expectation/no-replay failure fixtures,
full native batch, anchored teach Next/Exit/cancel/focus, and human demonstration simulation.
