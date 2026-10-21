# RM-040D3 fail-first VM contract

Run only with the shared lock:

```sh
cargo build -p mcu-substitution-guard --release --example owner_protocol_fixture
install -m 755 target/release/examples/owner_protocol_fixture dist/mcu-owner-protocol-fixture
"$HOME/Library/Application Support/macos-computer-use/e2e-lock.sh" bun scripts/vm-e2e.ts run mcu-macos-27 rust-type-text-d3
```

Failure cases written before finishing the suite:

1. The public MCP schema omits `disable_substitutions`, or the engine silently ignores it.
2. Suspension changes global preferences, an unrelated app domain, or unrelated keys.
3. A prior boolean, integer, string, array, or absent key loses its exact binary-plist value.
4. The owner runs in the host process, leaks submitted text, or creates a permissive journal.
5. EOF, SIGTERM, a deadline, cancellation, host death, or target exit strands a suspension.
6. An owner crash loses the write-ahead snapshot or startup does not recover it.
7. A live reused PID with a mismatched start identity blocks recovery or is signalled.
8. Restoration overwrites a user change, conflates integer zero with false, or recreates a user-deleted key.
9. An absent prior is restored as false instead of being removed.
10. A sandboxed target causes global/container writes or claims an app-domain suspension.
11. A fixture that changes inserted text is marked verified, or gains successor replay authority.
12. Cancellation, failure, observation, or restart causes a second text dispatch.
13. Diagnostics, owner output, journals, or the public verdict contain submitted text.
14. A fixture gate is never reached/released; bounded waits must fail rather than hang.
15. Reserved CoreFoundation application IDs reach recovery, a lock or a preference write.
16. An individual prior over 1,000,000 hex bytes, or an aggregate journal over 2,000,000 bytes,
    causes even one preference write before refusal.
17. A helper exits with its final restoration event buffered and the engine misses that event.
18. Malformed readiness or timed-out setup with failed rollback claims a safe refusal, permits
    dispatch, or returns successor/replay authority instead of restoration-unknown.
19. A hard-linked existing lock is chmodded, rewritten or accepted.

The native fixture blocks at an explicit file gate after one setter entry. Tests await
that marker and release the gate; they do not infer dispatch from a timed sleep.
Preference evidence is read by an independent Swift/CoreFoundation CLI in the VM.
Every value is compared as its exact binary-plist hex or JSON null for absence.
The scenarios include independent sibling-owner EOF, SIGTERM and deadline
round trips, a killed owner with a live unrelated reused PID, and engine startup recovery.
The observer maps its global selector to `kCFPreferencesAnyApplication`; a literal
`NSGlobalDomain` application ID is not a global-domain observation. The real global snapshot
is compared while the insertion gate holds a live suspension and after restoration.
The global-domain comparison covers the ten substitution keys; unrelated app keys and
the sandbox container preference file must also remain unchanged during dispatch.

Expected public contract: `disable_substitutions: true` on `mcu_rust_type_text`,
`ActionResult.substitutions`, and the packaged `dist/mcu-substitution-guard` sibling.
The pre-D3 product failed `public_schema_accepts_disable_substitutions`; the integrated product
passes it. The final focused 26-scenario artifact is
`~/Library/Caches/mcu-vm/mcu-macos-27b/out/2026-10-21T07-22-56-912Z/summary.json`, and the final
D1-D3 parent artifact is `2026-10-21T07-31-27-744Z/summary.json` under the same root.

`artifacts/rust-type-text-d3-*/result.json` is the shareable verdict: names, counts,
timings and SHA-256 digests only. Raw snapshots, journal copies, fixture state and
failure stacks stay under `private/` (0700; evidence files 0600). A failed case
produces a failed verdict and never counts as runtime certification.

The non-shipped `owner_protocol_fixture` is staged in `dist/` before VM sync because Cargo's
`target/` is deliberately excluded from the guest. Protocol cases stop the guest engine,
back up its real sibling guard, temporarily install the example at that same guest path,
and restore the real binary in `finally`. The example never writes preferences or journals.
The setup cases verify exact public refusal/unknown codes, zero setter entries, no authority,
and no replay after both observation and engine restart. The buffered final-output-after-exit
case holds a native setter gate until the adversarial owner exits when dispatch reaches that
gate. It also accepts a safe setup refusal before dispatch. It does not force the exact
empty-read/`try_wait` interleaving and must not be counted as deterministic drain-ordering
race coverage. The runtime drain race is statically fixed and reviewed; VM proof of that
specific race remains outstanding.
