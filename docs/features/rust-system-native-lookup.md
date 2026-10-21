# Lifecycle native PID lookup regression

Failure inventory recorded before implementation: VM run `2026-10-21T15-34-13-989Z` reached
14/24 scenarios, then Activate returned consumed-authority unknown with `application_not_found`
although the same exact fixture process was still active and later reaped by identity-checked
cleanup. A transient direct AppKit PID lookup must not erase a process already resolved from
Workspace. Use one bounded exact-PID native lookup across lifecycle identity, dispatch and
finished-launch checks. Preserve executable, bundle, launch-date and policy validation; never
substitute a name/bundle match or replay a consumed action.

The shared helper prefers a live exact-PID direct result, otherwise reads one Workspace snapshot
of at most 4,096 entries and returns only that same live PID. Identity, Activate/Quit and launch
completion all use it. Final consumed-authority checkpoints and process-instance checks remain.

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

## Candidate evidence

The existing activation scenario saves `private/native-lookup.json` around its single real
Activate call: reply (including failure), native fixture state, exact executable and process start
before/after, and the historical artifact references above. It does not inject a direct-lookup
miss or replay an uncertain action. The regression occurred in the real VM; deterministic
cache-fault injection is not claimed. The scenario count is unchanged.

Central must rebuild and repeat `rust-system-lifecycle` to establish the candidate's runtime
result. The implementation lane runs focused static checks only: Clippy, Rust formatting,
repository check, Biome and staged-size/diff checks. Logs are at
`/tmp/rm044-native-lookup-fix61-{clippy,check,format,size}.log`. No full build, VM, fixture, browser
or host UI ran in this lane.

See [lifecycle contracts and central gates](rust-system-lifecycle.md).
