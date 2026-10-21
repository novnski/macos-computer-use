# Lifecycle native PID lookup regression

Failure inventory recorded before implementation: VM run `2026-10-21T15-34-13-989Z` reached
14/24 scenarios, then Activate returned consumed-authority unknown with `application_not_found`
although the same exact fixture process was still active and later reaped by identity-checked
cleanup. A transient direct AppKit PID lookup must not erase a process already resolved from
Workspace. Use one bounded exact-PID native lookup across lifecycle identity, dispatch and
finished-launch checks. Preserve executable, bundle, launch-date and policy validation; never
substitute a name/bundle match or replay a consumed action.

The initial correction used a live exact-PID direct result or one Workspace snapshot capped at
4,096 entries. The second VM run below showed that repeating even that fallback after consumption
was insufficient: both inventories can temporarily omit the exact still-live process.

The current request retains the native handle obtained by successful pre-consumption identity
validation. Revalidation reads only that handle and the exact PID's executable/liveness: exact
PID, not terminated, valid unchanged launch date/executable/bundle/name and current policy. It
never consults direct lookup or Workspace again. Common post-consumption validation, both window
target reads, Activate/Quit dispatch, their confirmation loops and final action readback share
this check. Launch returns the native handle already selected from its first-party candidate
read for final validation. Fresh observations may still use the bounded initial lookup. Handles
remain request-local; no AppKit object is stored in cross-thread authority or given an unsafe
Send wrapper. Final checkpoints, unknown outcomes and no-replay semantics remain unchanged.
The retained path also evaluates category policy from that same handle's bundle URL, distinguishing
an absent category from unavailable metadata. See [retained category policy](rust-retained-category-policy.md).

## Observed failure

This is historical regression evidence, not a verdict on the fix. The host exchange directory is
`/Users/iulian/Library/Caches/mcu-vm/mcu-macos-27b/out/2026-10-21T15-34-13-989Z/`; its lifecycle
artifact is `artifacts/rust-system-lifecycle-1792596863539/`.

- `summary.json` reports 14/24 and `system_action_outcome_unknown(application_not_found)`.
- The final `private/receipts.json` entry is Activate request
  `e6140589-5824-49ff-8d70-7d665b3ae272`, observed at `2026-10-21T15:34:45.463Z`.
- `private/fixture.json` retains `pid:1321`, `active:true`, instance
  `2A19D1EB-3FC2-4339-9343-5F5F9A80E1B7`.
- `private/fixture-cleanup.json` subsequently identifies that exact executable/PID/start instance
  and records TERM plus `original-instance-exited`.

The repeated direct-only lifecycle lookups were inconsistent with the existing resolver's
Workspace fallback. The fix removes that inconsistency without repeating an uncertain action.

## Follow-up failure with fallback

Host exchange `mcu-macos-27b/out/2026-10-21T15-48-56-377Z/`, artifact
`artifacts/rust-system-lifecycle-1792597747267/`, again reports 14/24. Its
`private/native-lookup.json` records Activate request `2a92afcf-22dd-4a85-8025-b6d67eeb2ce4`
returning unknown with `application_not_found` while both before and after retain PID `1310`,
start `Wed Oct 21 15:49:10 2026`, the same exact fixture executable and instance
`56EB93E8-987D-47D4-81C0-1BC3ED2BDE43`. The fixture's `active` flag is false in both observations.
`private/fixture-cleanup.json` later identifies that PID at kernel start seconds `1792597750`,
microseconds `148097`, and records TERM plus `original-instance-exited`. These are historical
native observations, not a runtime verdict on the retained-handle correction.

## Candidate evidence

The existing activation scenario saves `private/native-lookup.json` around its single real
Activate call: reply (including failure), native fixture state, exact executable and process start
before/after, and both historical artifact references above. It does not inject a direct-lookup
miss or replay an uncertain action. The regression occurred in the real VM; deterministic
cache-fault injection is not claimed. The scenario count is unchanged.

Central must rebuild and repeat `rust-system-lifecycle` to establish the candidate's runtime
result. The implementation lane runs focused static checks only: Clippy, Rust formatting,
repository check, Biome and staged-size/diff checks. Logs are at
`/tmp/rm044-retained-handle-fix61-{clippy,check,format,size}.log`. No full build, VM, fixture, browser
or host UI ran in this lane.

See [lifecycle contracts and central gates](rust-system-lifecycle.md).
