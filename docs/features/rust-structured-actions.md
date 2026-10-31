# Rust structured automation

The Rust engine accepts `structured` requests with an `action` and an `args`
object. Actions preserve the public worker contracts: `shortcuts`, `shortcut_run`,
`app_actions`, `script_run`, and `structured_cancel`. Responses retain helper
permission/event details and failures retain `details.outcome` across engine IPC.

Shortcuts discovery and execution use `/usr/bin/shortcuts`, resolve names against
an actual listing, and run by identifier. A private fixture CLI is accepted only
when both explicit test grants and a private engine socket are configured. Input
and output files live in a private per-run directory. Saved output never replaces
an existing path. Timeouts and cancellation after CLI dispatch remain unknown:
stopping the CLI does not establish that Shortcuts stopped its underlying actions.

Scripts first pass a source lexer that constrains app references and refuses
bridges and dynamic code constructs. Execution belongs to the independently
signed `macOS Computer Use Scripts.app`. The engine compares its relocated copy
with the embedded helper, verifies its signature and launches through
LaunchServices. The copy lives outside the worker bundle so it cannot inherit the
worker's Screen Recording identity. The helper independently refuses unexpected
privacy grants and constrains each outgoing Apple Event to the selected app.

The private helper directory contains `request.json`, an atomic `pid` marker,
an atomic `response.json`, and a durable `delivered` marker written before the
first target event. Parent cancellation verifies the helper executable associated
with its PID before signalling it. Run IDs also support cancellation that arrives
before registration. Registry entries, processes and run directories are cleaned
up when the request ends. Pause, Stop and changed app blocks are polled while runs
are active. Structured mutations retire prior observation authorities.
They also fence app-only menu commands until a fresh observation or capture of the
target. Generations prevent an observation that raced the mutation from clearing
that fence; the bounded metadata fails closed when an older session is evicted.

The `AutomationPrompt` preference is read from the operator's persistent defaults
domain, excluding launch argument overrides. Permissions report `automationPrompt`
as `never` or `allow`. A protected-window static-text probe can establish an
actually visible Automation prompt; timeout alone cannot. No system prompt is
answered by the engine. Script activation/reopen events are suppressed while the
remaining background commands can complete.

App Intents discovery reads bounded JSON artifacts from installed app bundles and
reports their observed format and provenance. Direct cross-app invocation remains
unavailable through public APIs; a shortcut built by the user is the execution
route.

The preimplementation [failure inventory](rust-structured-failures.md) describes
the isolated failure cases. VM acceptance is `bun e2e/rust-structured-actions.ts`
after preparing the signed Rust app bundle. Each run retains `results.json` with
request receipts, permission identity, observed failures, recovery and focus
readback. Source checks alone do not establish native runtime acceptance.
