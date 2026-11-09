# Remaining work at the requested stop

The user requested a commit and push of the integrated work, a remaining-work note, and then
a stop. Development stopped on 2026-11-09. All eight worker chats are idle. The sole VM,
`mcu-macos-27`, is stopped. This checkpoint is unfinished work, not release acceptance.

## Last verified candidate

Build `8b81dcb2c5669ae2` completed source checks, Rust formatting/Clippy, evaluation typechecking,
targeted Swift typechecks, the signed arm64 build and catalog checks. Its source was still based
on `b1fdd8df` with the completion-round changes. This checkpoint adds documentation after that
run; only documentation and trailing-blank cleanup followed it.

- Session: `2026-11-09T10-40-31-971Z` under `~/Library/Caches/mcu-vm/sessions/`.
- Export: `2026-11-09T10-47-31-959Z` under `~/Library/Caches/mcu-vm/mcu-macos-27/out/`.
- Result: **11 passed, 5 failed of 16 selected suites**, complete and host-verified export.
- Passed: VM workflow, native, main C2 capture artifacts, CLI capture artifacts, marks,
  marks-electron, launch-window wait, real launch-wait expiry, system lifecycle, physical
  desktop surfaces and native-daemon/off-Space behavior.
- Failed: C2 capture follow-through, restricted prefix, coherence, topology and physical
  Space guard. These failures remain recorded. There is no accepted full matrix on this source.

The main C2 gate proves PNG/JPEG byte equivalence through inline/file/JS, owner and engine
isolation, expiry/read pinning, privacy invalidation, failed-publication cleanup, legacy fallback,
one action effect despite output failure, ordered action/batch output, consumed authority,
concurrent privacy/Stop invalidation and bounded quotas. CLI covers atomic file output, no
recapture on output failure, legacy negotiation, owner-bound discard and more than 50 distinct
VisualSettle frames. Production capability is still **disabled** in `capture_artifact_runtime.rs`.

Marks passed 61 native checks and all five Electron checks. The exact owned foreground sentinel
activated once and restored the original Terminal once; pointer, window order and frames were
verified. The real launch-wait expiry case passed after 132 seconds. Earlier focused evidence
also accepts C3's independent search oracle and rebuilt legacy baseline startup. These scoped
results do not replace final-source acceptance.

## Next implementation and verification

1. **C2 follow-through oracle.** The batch completed, but the test collected `finalCapture`
   before the step captures. Integrate the reviewed `lane-f/c2-batch-oracle-08/v2` patch, which
   preserves ordered byte equality and binds each semantic capture ID to its final public
   content index. It also supports non-batch JS output without assuming a native envelope.
   Run the full follow-through suite; its later display/noise/privacy cases remain unverified.
2. **Restricted-prefix successor.** The real semantic AXPress succeeds exactly once, but the
   fixture changes only a state file, so adaptive settlement can legitimately request another
   observation. The unapplied `d/round-8/repairs/prefix-observable-successor.patch` exposes a
   stable AX press counter. It retains strict new-successor, retained-subset, coordinate-refusal
   and old-observation rejection assertions. Verify this before accepting restricted authority.
3. **Coherence secure wrapper.** The canonical secure field is redacted, but its direct
   same-frame `AXUnknown` wrapper has an unclassified scalar representation. Do not accept an
   arbitrary value or assume a leak. The unapplied diagnostic patch records only length and
   character classes. Identify the exact safe representation or fix any proven product exposure;
   preserve canonical AX redaction, the canary checks and independent PNG masking evidence.
4. **Fullscreen window selection.** Topology passes 97 checks before exiting fullscreen from
   another Space fails exact-window selection. The integrated bounded main/focused fallback did
   not resolve it. The next diagnostic patch records the actual same-read AX/CG candidate IDs,
   match counts and source routes without text or extra reads. Establish whether the row is
   absent, remapped or duplicated before adding retained-proxy behavior. Preserve the existing
   refocus, fullscreen-exit and restoration assertions; no activation workaround or input replay.
5. **Physical Space guard.** The exact AXPress dispatched once and the escape window entered
   fullscreen, but restoration reported `prior_space_restore_unconfirmed`. Later app-focus
   recovery does not prove Space restoration. A partial diagnostic draft preserves the existing
   native stop reason and a passive failure snapshot. Finish and review it before repairing
   behavior. Do not turn the failed restoration into a passing focus-only check.
6. **Approved Chromium restriction.** The user approved refusing fully covered background
   left-clicks before input. The seventh run proves five real stacking changes with unchanged
   foreground focus and pointer. Integrate the reviewed covered-click and same-observation reuse
   patches, then complete the unfinished explicit Primer scroll/drag extension: those routes
   generate the same left-click pair. Preserve plain right-clicks, ordinary public scrolling,
   semantic AXPress and authorized foreground actions. Verify zero input/effects, preserved
   cover/order/focus/pointer, reusable refused authority and the independent browser alternative.
   Plain drag's separate left-down behavior remains unqualified; do not claim it was measured.
7. **Real Executor acceptance.** Current SDK gateway/catalog tests are not the real Executor
   client. The installed Executor `1.6.11-local.1` can run with isolated guest state and an explicit
   loopback endpoint. The unfinished `lane-e/executor-gate` draft must not be integrated as-is.
   Finish asset allowlisting/pins and destination permissions, reconcile the staged worker path,
   verify wire shapes, Always-run policies and cleanup, and keep generated auth/DB state outside
   exported artifacts. Test reconnects, one native action/readback and capture through the real
   CLI. Do not alter the existing host-bound Executor connections or add a product dependency.

## Gates after stabilization

1. Finish the private C2 gates. Enable the production flag only after they pass, integrate the
   ordinary activation test, and prove the installed signed app negotiates binary captures while
   refusing private diagnostics. Check MCP inline, JS file, direct CLI and legacy fallback paths.
2. Run the **full in-scope ordinary matrix on the activated candidate**, including clean install,
   upgrade/rollback and the separate real Executor gate. The accepted baseline must remain intact.
3. Only then apply the staged legacy retirement slices. Preserve independent fixture adapters
   and the rebuilt pre-Rust baseline. Rerun setup/operator/baseline checks. Finish arm64-only
   packaging, exact slice checks and the Agent Desk support statement.
4. Commit the final reviewed source, prepare its signed product once, and run the final full
   matrix. Create the local signed package from those same bytes. Run the reviewed actual-DMG
   installation/upgrade/rollback/uninstall gate immediately followed by native-actions, with
   verified exports and stopped-VM readback. No remote release publication is authorized.
5. Complete source-bound build/startup/gateway/telemetry/idle/memory performance evidence and
   paired zero-model benchmark setup/teardown proof. Only then run the bounded matched Anthropic
   comparison and reconcile the durable ledger. No paid generation has occurred in this round.
6. Update all remaining tracker rows against final evidence. Keep measured limitations explicit,
   including marks' unverified red 1x crop-recovery case, timeout/SIGTERM restoration and the
   measured occluded counter label. Do not infer a full feature pass from a focused suite.

## Scope and preserved drafts

- macOS 27 on Apple Silicon only, one existing VM, no host fixtures/UI/install or permission
  changes. Leave it stopped after each run. No new VM, clone, golden image or UTM workflow.
- Agent Desk is excluded by the user's decision. Its public refusal/no-effects and recovery
  exclusion are integrated. Strict Desk-only scenarios remain explicit/deferred.
- Background Chromium Command-click refusal is already integrated. The later covered-left-click
  refusal is approved but unapplied at this checkpoint.
- The benchmark ledger is `/Volumes/iulianT7/mcu-vm/benchmark-spend-ledger.json`: $25 initially
  allocated within the user-reported $200 Anthropic credit ceiling, $0 paid in this round,
  historical lifetime spend unknown. Preserve it; do not reset it. Credentials remain local
  and ignored by Git. Do not print or copy them into evidence.
- Rebuilt baseline: `/Volumes/iulianT7/workspace/artifacts/mcu-rebuilt-baseline-20261109/runtime`,
  manifest SHA-256 `718510a5f8764a099ce5dae22641b0c1510aa04befc77e4511e3d2baf22a9750`.
  It is a documented reconstruction, not recovered original bytes.

Unapplied drafts, their preimages, manifests, plans and scoped audits are preserved at
`/Volumes/iulianT7/workspace/artifacts/mcu-completion-handoff-2026-11-09/` with a hashed file
manifest. Its README is the entry point. Recheck every preimage before applying a draft.
The actual integrated implementation is in this Git checkpoint; archived drafts are not
accepted code. The original failed and passing VM artifacts remain in the existing CAS store.

Important archive paths include `lane-c/covered-chromium-click`, `lane-c/covered-chromium-reuse`,
`lane-c/covered-chromium-primer`, `lane-b/window-selection-diagnostic`,
`lane-b/space-guard-diagnostic`, `d/round-8/repairs`, `lane-f/c2-batch-oracle-08/v2`,
`lane-f/ordinary-activation-r7`, `lane-e/retirement/fourth-candidate`,
`lane-e/final-package-workflow`, `lane-e/executor-gate`, `lane-a/performance/current`, and
`lane-h/eighth-marks-acceptance`.
