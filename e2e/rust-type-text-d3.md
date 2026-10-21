# RM-040D3 fail-first VM contract

Run only with the shared lock:

```sh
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

The native fixture blocks at an explicit file gate after one setter entry. Tests await
that marker and release the gate; they do not infer dispatch from a timed sleep.
Preference evidence is read by an independent Swift/CoreFoundation CLI in the VM.
Every value is compared as its exact binary-plist hex or JSON null for absence.
The fourteen scenarios include independent sibling-owner EOF, SIGTERM and deadline
round trips, a killed owner with a live unrelated reused PID, and engine startup recovery.
The global-domain comparison covers the ten substitution keys; unrelated app keys and
the sandbox container preference file must also remain unchanged during dispatch.

Expected public contract: `disable_substitutions: true` on `mcu_rust_type_text`,
`ActionResult.substitutions`, and the packaged `dist/mcu-substitution-guard` sibling.
The current pre-D3 product should fail `public_schema_accepts_disable_substitutions`.
That is an expected fail-first assertion, not a recorded VM result. The integration
lane owns execution of the command above after combining the product and suite branches.

`artifacts/rust-type-text-d3-*/result.json` is the shareable verdict: names, counts,
timings and SHA-256 digests only. Raw snapshots, journal copies, fixture state and
failure stacks stay under `private/` (0700; evidence files 0600). A failed case
produces a failed verdict and never counts as runtime certification.
