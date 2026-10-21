# Rust browser transport (RM-051)

This migration foundation owns Chromium native-message framing, a private registry, authenticated
loopback WebSockets and scoped CDP request/event delivery. It does not replace the production
TypeScript browser host. RM-052 supplies fresh browser policy authority; RM-053 owns DOM/browser
operations. Until those adapters exist, the executable permits only transport metadata, debugger
setup and cleanup. It refuses page content, evaluation, input, navigation and arbitrary wrapper
commands with `unsupported_api` before writing a native message.

## Failure inventory (before implementation)

The VM E2E must exercise the shipped Rust executables and their public caller API, with a framed
extension peer, and retain a repeatable JSON artifact. No unit tests or host UI are used.

1. Native headers arrive one byte at a time; bodies contain multibyte UTF-8; multiple frames arrive
   together. EOF between frames is normal; truncated/zero/oversized frames and invalid JSON fail
   closed before allocating an attacker-selected body.
2. Native stdout contains only length-prefixed JSON. Native output is bounded to one MiB; protocol
   2 large CDP packets use bounded base64 chunks. Slow native readers cannot grow a queue forever.
3. A missing, malformed, non-ASCII or wrong-length token, an Origin header, a wrong WebSocket path,
   malformed scope or duplicate headers cannot acquire a connection. A reset during a rejected
   handshake must not kill the host. Authentication failures must not disclose the credential.
4. Registry directories/files can be symlinks, broad-permission or foreign-owned. A stale record
   can name a reused PID or another profile. Discovery requires private ownership, matching PID
   filename and an authenticated live process/instance probe; normal exit removes only its own
   record. Crash leftovers are ignored, never treated as live sessions.
5. Multiple callers can reuse the same CDP id. Responses/events route only to the originating
   connection; selected tabs and isolated profile owner tasks cannot be widened by request data.
   Read-only tab inventory may enumerate a profile; CDP target operations stay in the selected tab.
6. Responses can arrive out of order; peers can send ping/pong, malformed JSON, oversized messages,
   unknown response ids, errors, event storms or a sudden close. Pending requests and event queues
   remain bounded; lost events are surfaced by the bounded broadcast receiver.
7. Cancellation/deadline before enqueue sends nothing. After enqueue, cancellation, timeout,
   dropped futures and connection loss close the connection and report uncertainty. No command is
   replayed or transparently reconnected. Queued commands are discarded when a client closes.
8. Host stdin closes, native output fails, a caller drops or SIGTERM arrives. Connections close,
   extension disconnect messages release attachments, and pending Rust requests terminate. A new
   host has a fresh credential; the extension's profile instance id may persist. Callers must
   rediscover explicitly and prove the current PID and instance through authenticated status.
9. Telemetry must contain safe event labels/counts only: no URL, tab title, task/profile content,
   token, request method supplied by a caller, argument, result, native error text or native packet.

Review regression inventory, before the follow-up fix:

- A registry entry can be a FIFO without a writer. Discovery must reject it without blocking;
  hard-linked records, a public directory and an instance id that fails the live probe are ignored.
- A native reader can stop consuming while a caller queues commands and disconnects. After the
  reader resumes, commands that had not started writing must be discarded. Shutdown may drain
  disconnect packets only, never queued commands or scopes.
- A caller can retain an event subscription while consuming more than 64 events through completed
  requests. Its receiver must report `Lagged`; the suite must not claim silent delivery.
- Native stdout can deliver several frames in one JavaScript read. A fixture waiter must rescan all
  frames received since its cursor; a one-shot event loop can otherwise miss a later disconnect in
  the same read and falsely report a host failure.
- A failed probe or host cleanup must terminate its child and still retain the result artifact.
- A caller can declare a large WebSocket frame and withhold its body. The host must reject the
  frame header at its metadata bound, rather than reserve the future 80 MiB CDP transfer budget.
- An authenticated peer can declare a response larger than the host's two MiB routing bound and
  withhold its body, or fragment an oversized reply. The Rust caller must close promptly, resolve
  the pending request as uncertain and refuse reuse, without waiting for the request deadline.
- A peer can return an error with a nonnumeric code, neither or both a result and an error, or an
  unsolicited compressed frame. Invalid replies must close the caller and report uncertainty,
  never a normal remote error or a reusable connection.

## Caller and extension contract

`mcu-browser` is a standalone Rust library; `mcu-browser-host` speaks the existing extension's
`hello`/`ready`, `scope`, `cdp`, `disconnect` protocol. The production native-messaging manifest is
not changed by this migration. Registry records retain the existing shape, but discovery requires
the Rust host's authenticated `/status` response to match both the PID and extension instance id.
Legacy hosts without that identity proof are deliberately not selected by the Rust caller.

`BrowserTransport` is object-safe and independent of `mcu-js`:

```rust,ignore
fn scope(&self) -> &BrowserScope;
fn request(&self, request: BrowserRequest, control: BrowserControl) -> BrowserFuture<'_>;
fn events(&self) -> tokio::sync::broadcast::Receiver<serde_json::Value>;
fn close(&self);
```

`BrowserScope` fixes `task_id`, `tab_id` and `endpoint_id` at connection time. `BrowserRequest`
contains `method`, JSON `params` and optional `session_id`; session/content dispatch is refused
until the policy/browser owners are integrated. `BrowserControl` carries a whole-call `Duration`
budget and `CancellationToken`. A synchronous JS isolate may call through its captured Tokio
handle from a blocking thread, using the JS context's remaining deadline and cancellation token.
Reset/close must cancel that context before replacing an adapter. No crate dependency is needed
from `mcu-js` to this implementation.

Requests canceled or expired before enqueue report `Cancelled`/`Timeout` without dispatch. After
enqueue, canceled, timed-out, dropped or disconnected calls report `Uncertain` and poison the
connection. There is no automatic replay or reconnect. Remote error text is not copied into Rust
errors; `Remote { code }` retains its numeric identity. A terminal local
`MacOSComputerUse.transportClosed` event tells subscribers to observe again. A broadcast `Lagged`
error also requires a fresh observation. Malformed replies (missing or ambiguous result/error,
or an error without an integer code) poison the connection and resolve pending calls as uncertain.

The initial allowlist is `Browser.getVersion`, `Browser.close`, `Target.getBrowserContexts`,
`Target.getTargetInfo`, `Target.getTargets`, `Target.setDiscoverTargets`, `Target.setAutoAttach`,
`Target.attachToTarget`, `Target.detachFromTarget`, `MacOSComputerUse.listTabs` and
`MacOSComputerUse.endTask`. Both the public caller and native host enforce it. The host forwards
only CDP `id`, `method` and `params`, never client/task identities supplied in a command. The
extension remains responsible for resolving opaque CDP target ids within its fixed selected-tab
scope. Only `Target.*` upstream events are routed by this transport-only stage.

The listener is IPv4 loopback only. A fresh 256-bit bearer credential is read from a 0600 record
under a 0700 directory; credentials are checked in headers, never URLs. Origin-bearing requests
and duplicate authorization/task headers are refused. Task ids are local isolation handles for
trusted same-user clients, not a sandbox against another process running as that same user.
Isolated-profile discovery/connection requires its exact owner task; this crate does not create,
launch or delete browser profiles.

Bounds: 16 clients, 32 in-flight requests per client, 64 KiB metadata params, 68 KiB incoming
WebSocket frames/messages (rejected from the declared length before body allocation), 16 KiB HTTP headers,
four queued responses/events per host client, 64 broadcast events per Rust caller, 256 KiB caller
event packets and two MiB host response/event packets. The Rust caller enforces the same two MiB
frame/message bound, including fragmented messages, before reserving an oversized frame body.
WebSocket compression is not negotiated and unsolicited RSV bits fail closed. A slow peer is
disconnected. Native input accepts at most 64 MiB; output frames are at most one MiB. The protocol-2 encoder supports future
authorized CDP envelopes up to 80 MiB as 384 KiB base64 chunks. Partial native frames have a 30 s
budget; initial hello 15 s, HTTP/WebSocket handshakes 5 s, caller connect 10 s. Every write/cleanup
path is bounded. No timer polls browser policy or launches a worker in this stage.

## Verification state

VM command (orchestrator only):

```sh
"$HOME/Library/Application Support/macos-computer-use/e2e-lock.sh" \
  bun scripts/vm-e2e.ts run mcu-macos-27 rust-browser-transport
```

`e2e/rust-browser-transport.ts` launches the real Rust host and VM-guarded `mcu-browser-probe`.
It writes `artifacts/rust-browser-transport-<stamp>/result.json` with one outcome per scenario;
private registry/trace files stay under its 0700 `private/` directory. It covers malformed and
partial frames (including a simultaneous HTTP accept), auth/origin rejection, unsupported/scope
refusal, out-of-order replies, event isolation/loss notification, cancellation/deadline/dropped
futures, closed-client native queues, native v2 chunks, profile ownership, registry permissions,
symlinks/hard links/FIFOs/instance mismatch, oversized WebSocket frame headers, SIGKILL uncertainty,
restart credentials, exit cleanup and payload-canary telemetry scanning.

The isolated-profile regression also bypasses discovery deliberately with valid endpoint
credentials: a foreign task must receive HTTP 403 before any native scope is emitted. The
owner then opens the same endpoint, supplies forged task/client fields on an allowed metadata
request, and verifies that only its authenticated task/tab scope reaches native messaging and
that closing the connection emits its own disconnect packet.

The framed fixture proves transport behavior, not later policy/permission or DOM/API parity.
RM-051 is completion-certified for its transport-only scope by both the framed-peer suite and the
real Chrome/extension gate below. RM-052 still owns browser policy and RM-053 still owns DOM and
browser-operation parity; the production TypeScript manifest therefore remains unchanged here.

Static handover, 2026-10-21:

- `cargo fmt --all -- --check`: passed.
- `cargo clippy -p mcu-browser --all-targets --locked -- -D warnings`: passed
  (`/tmp/rm051-clippy.log`).
- `bun run check`: passed; three existing warnings and one existing info diagnostic remain in
  unrelated files (`/tmp/rm051-check.log`). Changed files have no lint/format diagnostics.
- `bunx tsc -p eval --noEmit`: passed after `bun install --frozen-lockfile` in `eval/`
  (`/tmp/rm051-eval-check.log`); no dependency manifest/lockfile changed for that install.
- `bun run check:staged-size` and `git diff --check`: passed.
- Full `bun run build`: started, then stopped at the parent's explicit instruction to centralize
  full builds. The worktree's shell/Bun/Swift descendants received SIGTERM and a process readback
  confirmed none remained. No full-build verdict is claimed (`/tmp/rm051-build.log`).
- VM E2E, Chrome/extension and performance gates: not run by this side session. The parent owns
  those gates and the final integration build. No UI test, browser or native fixture ran on the host.

Review follow-up, 2026-10-21: native output now discards a closed client's queued scopes/commands
and drains only disconnect packets at shutdown; registry opens are nonblocking before checking
regular-file metadata; incoming WebSocket bounds match the metadata-only API. The VM suite adds
the regression cases listed above and retains its result artifact after child-cleanup failures.
These added E2E cases have not been executed by this review session.

Review static gates passed: `cargo fmt --all -- --check`, focused all-target `mcu-browser` clippy
with warnings denied, `bun run check` (the same three unrelated warnings and one info), eval
TypeScript checking, the staged 20 KB file-size gate and `git diff --check`. Logs are
`/tmp/rm051-review-{fmt,clippy,check,eval}.log`. HTTP stream/authentication and E2E HTTP helpers
were extracted into focused modules to keep the changed authored files below the size gate.
No full build, VM, browser or host transport process was run during review.

Final adversarial audit, 2026-10-21: the caller's receive budget now matches the two MiB host
routing bound, replacing the future-transfer 80 MiB allowance. Invalid reply envelopes keep their
sender pending until connection shutdown, so they yield `Uncertain`, emit the terminal event and
refuse reuse. `e2e/rust-browser-transport-client.ts` adds six VM-only wire-peer scenarios through
the real Rust probe: a withheld oversized body, fragmented oversized response, nonnumeric error
code, absent outcome, ambiguous outcome and unnegotiated compression. The first five distinguish
the reviewed implementation from this fix; the compression scenario preserves an existing bound.

Final-audit static gates passed: workspace formatting, focused all-target `mcu-browser` clippy
with warnings denied, `bun run check` (three existing warnings and one info in unrelated files),
and eval TypeScript checking. Logs: `/tmp/rm051-finalaudit61-{fmt,clippy,check,eval}.log`.
Full build, the `rust-browser-transport` VM artifact, real Chrome/extension coverage and the
performance verdict remain central gates; no browser, host transport, fixture or VM ran here.

Integration preparation, 2026-10-21: the four RM-051 commits through `106b07b` were applied to
base `e3de385`. The only conflict was the Rust product lists in `scripts/build.ts`; both browser
executables and the base's substitution guard remain in build/copy/provenance lists. Audit of
caller cancellation/liveness, queued native cleanup, FIFO/nonblocking registry access, frame and
queue bounds, authenticated PID/instance identity and isolated ownership found no further
product defect. Added VM E2E coverage directly exercises the listener ownership boundary and
owner disconnect behavior, rather than relying only on discovery filtering.

Focused static checks passed: workspace Rust formatting, `cargo clippy -p mcu-browser
--all-targets --locked -- -D warnings`, TypeScript checking of the transport E2E/imports and
build script, and Biome checking of changed TypeScript. Logs are
`/tmp/rm051-integration61-{fmt,clippy,tsc,biome}.log`. No full build or runtime suite ran here.
The integration handover required the central owner to build the integrated tree, review the
repeatable transport result (including `profile-owner-listener-and-cleanup`) and run both legacy
and real-extension regressions. Those completed gates are recorded below.

Integrated completion evidence, 2026-10-21:

- Full `bun run build`, `bun run check`, `bun run check:rust`, eval TypeScript, authored-size and
  diff checks passed. Logs: `/tmp/mcu-rm051-{build,check,check-rust,eval-tsc,size}-final.log`.
- Canonical VM summary:
  `~/Library/Caches/mcu-vm/mcu-macos-27b/out/2026-10-21T20-39-44-602Z/summary.json`.
  `native`, `rust-browser-transport`, `rust-browser-extension`, `rust-telemetry`, `rust-js`,
  `gateway-rust` and `browser-host` all passed (20 s, 2 s, 5 s, 6 s, 2 s, 64 s and 0 s).
- The framed transport artifact
  `artifacts/rust-browser-transport-1792615212789/result.json` records all 20 scenarios and clean
  cleanup. Its queued-close boundary repeats three times through real native-output backpressure.
- The real-extension artifact
  `artifacts/rust-browser-extension-1792615215306/result.json` records four passes: real Chrome to
  the shipped extension and Rust native host, all required isolated launch flags, Rust caller tab
  inventory plus scoped version metadata, and clean registry/telemetry shutdown. Its retained
  `connected.png` visibly reads `Connected to your Mac`.
- Two earlier combined runs exposed a fixture-only batched-event observer race: the expected
  disconnect existed in the retained packet list but was emitted after the one-shot listener had
  resolved on an earlier frame in the same read. The waiter now rescans from a packet cursor; the
  repeated queued-close suite and complete canonical run pass with the original five-second bound.
