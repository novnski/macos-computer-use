# Rust retained workflows and teach

The engine owns workflow files, recording state, native demonstration observers and teach
panel state. `SavedWorkflowRequest` carries the retained action and its arguments as data.
Files are comment lines plus a JSON `export default` object; no JavaScript is evaluated.
The session recorder surrounds engine dispatch, including direct tools, JS calls and action
contract wrappers. Refused input is excluded. Secure fields produce secret parameters and
stop replay for a user handoff.

The saved-workflow actions are `record`, `stop`, `cancel`, `status`, `list`, `get`/`load`,
`save`, `save_cache`, `delete`/`remove`, `run`, `demonstrate`, `describe` and `resolve`.
The final two provide the read-only retained WorkflowAX bridge and preserve the original
observation authority. Storage uses a private directory, no-follow file opens, atomic
exclusive publication or replacement, an advisory store lock and SHA-256 content tokens.
Cache writes compare the loaded content token under that lock.

The recorder accepts production `StartApp`, observation-scoped menu and window action-contract
requests. Saved window steps keep a semantic title and resolve a new system authority at replay;
session-local window IDs are excluded. Generated summaries are built after parameter replacement.

Replay resolves a fresh target for each step: validated cache, identifier, role/name,
ancestor path, then unique OCR text for clicks. Fragile targets remain explicit window-relative
points. Expectations use the shared prearmed native wait seed, including transient AX events.
Only refusals proving no dispatch permit one fresh resolution; uncertainty, cancellation,
user intervention and operator Stop prevent later actions. Reports retain the stopped step,
completed steps, verification, resolution, effect and an explicit observation handoff.

`NativeBatch` retains up to fifty legacy steps under one native action lock, including
delay and paired capture steps. Later element targets are revalidated against each fresh
successor. Visual text is resolved through a new capture; an unlabeled shape mark cannot
be reused after the observation changes. The shared action-contract wrapper owns effects
and expectations. A capture after the last mutation can export fresh action authority;
older capture IDs are removed from the result.

`TeachRequest` runs one to twenty anchored steps. `TeachControl` exposes raw show/poll/close.
The local operator UI returns actual panel/button geometry before show can succeed, reports
focus state, and acknowledges actual panel closure before the engine releases native panel
ownership. Next permits the declared actions after panel closure; Exit does not run them.

`DemonstrationControl` exposes start/poll/stop and retains a session-owned collector until
its AX observer and process-scoped mouse-button tap have stopped. No keyboard events are
subscribed to. Field values come from redacted AX observations and are coalesced before
click steps. Cancel discards the data; termination, timeout and operator Stop return an
unsaved review. Disconnect cancels the collector without releasing its ownership early.
Per-session ownership readback and cleanup notifications let the host retain a closing owner
lease until the collector and the actual native panel have acknowledged teardown.

Long-running callers and the socket host must both use
`workflow_request_budget_ms(&EngineRequest)` together with the caller's actual deadline.
The ordinary 65-second client timer and 120-second host ceiling cannot cover a valid
multi-step tutorial. The helper is an allowance; it never extends a caller deadline.

## Required acceptance evidence

Implementation is not native acceptance. Root owns the guarded build and VM lane; this worker
did not run a fixture, UI or VM on the host. The failure inventory precedes the implementation
in `docs/research-map/workflows-teach-failures.md`.

1. Build and lint the integrated engine/server/app after all collaborating action, wait,
   perception, presentation and transport changes are present.
2. Run `rust-saved-workflows` in the existing VM. It drives the Rust MCP process and actual AX
   fixture and retains `report.json`, compiled workflow source and `replay.json`. It covers
   private storage, recording, parameters, cache, invalid/link files, secret handoff,
   divergence without replay, missing targets and full native batch. Each embedded probe owns a
   private engine, so its look registry never reaches another probe. The freshness gates between
   sessions therefore run on one app-owned engine host with two connected sessions.
3. Run `rust-workflows`, `batch`, `waits`, `workflows`, `teach`, `interface`, `cancellation`
   and the operator UI's real-panel gate through the Rust production entrypoints. Keep
   geometry/focus screenshots, request reports and independently recorded fixture state.
4. Verify raw demonstration Done/Cancel, typing then click order, secure fields, menu paths,
   transient window expectations, timeout, app termination, Stop/turn end/disconnect and
   observer/tap cleanup. The operator UI gate must use real native buttons and readback.
5. Run the transport and lifecycle gates with the long-request allowances and cancel a live
   tutorial/demonstration. A registry entry alone does not prove that its native panel closed.

Focused embedded migration probes are useful engine evidence. Production acceptance must
also launch the app-owned host with the private workflow-directory override and use the
full public server catalog.
