# Rust substitution suspension

`RM-040D3` adds optional `disable_substitutions` to Rust typed text. It prefers Accessibility
insertion for ordinary AppKit `auto` text, including a foreground lease. Explicit keys and
Tab/Return keep their existing key routes. Suspension is an attempt to prevent substitution;
exact focused value and caret readback remains the condition for verified typing.

## Independent owner and recovery

The engine starts the packaged sibling `mcu-substitution-guard`. A standalone `mcu-server`
can also re-execute its `--substitution-guard` entrypoint. The connected app uses the sibling,
so restoration does not depend on its UI or engine event loop remaining alive.

The helper receives exactly one JSON line containing `domain` and `seconds`. It receives no
submitted, previous or expected text. It emits bounded `ready`, `finished` or static `error`
events. Normal finish closes stdin; worker death closes it through EOF. SIGTERM/SIGINT and
an independent monotonic deadline also restore. SIGHUP is ignored so launch-session death
does not terminate restoration. The engine requests 90 seconds; direct helper requests are
clamped to 1–120 seconds. This guard lifetime is separate from typed text's 20-second action
ceiling and the bounded passive AX readback.

Before changing preferences, the helper takes a per-domain nonblocking exclusive lock,
recovers abandoned journals for that domain, refreshes the domain and durably saves all
priors. A second live owner refuses. An unresolved journal blocks another suspension.
Engine construction also recovers abandoned journals before either hosting mode accepts
input. An owner is alive only when its PID and `proc_bsdinfo` start time both match.

Journals live under
`~/Library/Application Support/macos-computer-use/substitutions/rust/`. The directory is
0700 and journals/lock files are 0600. A new journal is fsynced and atomically promoted
without replacing an older journal; the directory is synced before preferences are changed.
Each JSON journal contains `version: 1`, `domain`, `ownerPid`, `ownerStart` (process start in
microseconds), `workerPid`, `workerStart`, `created` (epoch seconds), `deadline` (epoch
milliseconds), `written` (key names) and `priors`. A prior is lowercase binary-plist hex;
JSON null means that the app-domain key was absent. Boolean, numeric and absent priors remain
distinct. These records never contain typed text or AX field values.

Each prior is limited to 1,000,000 hex bytes and the complete serialized journal to
2,000,000 bytes. Both limits and every prior's decodability are checked before suspension;
recovery rejects an oversized or undecodable record before changing any preference. Existing
lock descriptors must be regular files owned by the current user, mode 0600 and singly linked.
Unsafe lock files are refused without changing their mode or contents.

Restoration refreshes the domain again. Only a key still holding the exact boolean false
written by this owner is replaced with its exact prior; an already restored prior is
confirmed, and a different value is `preserved_user_change`. The helper synchronizes and
reads every restored key back. Failed restoration retains the journal for recovery after
owner death. SIGKILL of both processes and system restart are covered by that journal path.

## Scope, reports and refusal

Only the target app's current-user, any-host preference domain is written. Global domains
are refused. Signing entitlements identify sandboxed apps without reading their containers
or prompting for access: they report `unavailable_sandboxed` and still require exact text
readback. Missing bundle IDs and unknown signing state report `unavailable_no_bundle_id`
and `unavailable_signature` respectively. They do not claim app-domain suspension.

Domains must have bundle-ID syntax. CoreFoundation's actual AnyApplication and
CurrentApplication selector strings and the global-domain aliases are rejected before
recovery, locking or writing.

`ActionResult.substitutions` reports suspension scope, affected/already-off key names,
restoration status, per-key status and termination reason. A changed non-exact value seen
by the bounded passive readback while protection was requested yields
`postReadError: substitutions_applied`, `typing.verified: false`, no successor authority and
no retry. The metadata contains no actual/expected text. No-op, unreadable or late readback
remains unconfirmed. A helper setup/journal failure refuses before typing. Unconfirmed
restoration downgrades a completed edit to unverified, requires observation and reports
`substitution_restore_unconfirmed`; an error exit with failed restoration has outcome unknown.
The same rule applies when begin is cancelled, times out or rejects a malformed helper event:
the original refusal is returned only after confirmed rollback. Guard setup errors explicitly
emit `substitution_restore_unconfirmed` when rollback failed, retaining the journal. The client
drains final stdout events after process exit before deciding restoration is unconfirmed.

## Verification boundary

The engine/helper pass the repository build, project checks and strict Rust fmt/Clippy. The native
fixture matrix, owner EOF/signal/deadline checks, stale/PID-reused journal recovery, exact
preference restoration and privacy scans run only in the test VM through the separate D3 E2E
suite. The focused 26-scenario suite passed on `mcu-macos-27b` at
`2026-10-21T07-22-56-912Z`; the final integrated D1-D3 gate passed at
`2026-10-21T07-31-27-744Z`. This evidence certifies the documented D3 contract, except for the
explicit empty-read/`try_wait` interleaving limitation below.

The unshipped `mcu-substitution-guard` example `owner_protocol_fixture` supports adversarial
client E2E without production fault hooks. Build it with
`cargo build -p mcu-substitution-guard --example owner_protocol_fixture --release` and copy it
as a temporary sibling helper in the VM only. `MCU_OWNER_PROTOCOL_FIXTURE` chooses
`exit_with_final`, `setup_refused`, `setup_rollback_unknown`, `defer_ready_until_eof`,
`malformed_ready_unknown`, `restore_failed` or `finish_on_eof`. It never accesses preferences
or journals, and waits for actual stdin EOF instead of sleeping.
