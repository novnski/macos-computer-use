# VM-only diagnostics

Some engine replies carry extra detail only inside the verified test VM. Each one below was removed
or deliberately kept on 2026-11-08 (W10), before distribution.

## Rule

A diagnostic stays only if all of these hold:

- it is gated by `private_vm_diagnostics()`: `MACOS_COMPUTER_USE_E2E_VM=1`, the private engine
  configuration with its test-grant guard, and a real hypervisor;
- it reports only codes, counts, timings and geometry deltas, never titles, values or text;
- outside the VM it changes nothing, and inside the VM it never changes a code or an outcome;
- an open investigation or recorded E2E evidence still uses it.

A diagnostic keyed to one fixture or test string in product code, or one whose investigation is
closed, is removed.

## Decisions

| Diagnostic | Decision | Reason |
| --- | --- | --- |
| `case35` capture diagnostics (`native_case35_capture_diagnostics.inc.rs`, uses in `native_capture`, `native_sck_capture`, `service_action_contract`) | Removed | Keyed to the native-actions fixture bundle and the activity summary `case35.capture-diagnostic`, and made extra AX and WindowServer reads after a failed capture. Case 35 passes, and in the integrated run its capture succeeded without the diagnostic firing. |
| `launchDiagnostic` (`native_lifecycle_start`, `service_lifecycle`) | Removed | It added a VM-only field to successful launch replies. No suite or artifact used it. The product already names the differing field in its unknown outcome (`launched_identity_changed:<field>`). |
| Lease counter trace (`restoreDiagnostic` on lease results, `foreground.rs`) | Kept | HID event counters and phase timings, only additive. Native-actions hover evidence and `rust-chromium-pointer` record it, and lease focus-restore failures are still open (W2, W5). Remove it once they close. |
| Pointer gates (`vm_diagnostic: gate=...` on `element_changed`, `native_pointer_window`) | Kept | Attribute names and frame deltas only; the refusal code and outcome stay the same. It names which gate refused, which W5's open `element_changed` failures need. Inside the VM, a refusal with no named gate pays for one extra read of up to 1 s. Remove it once W5 closes. |
| `readDiagnostic` on `observation_incomplete` (`native_system_read_gap`, `production_windows.rs`) | Kept | A reason code and counts on a refusal that issues no authority. It explains why a window read stayed incomplete. `production_windows.rs` itself is production code; only its three-line pass-through is diagnostic. |
| `titlebar_publication`, `fixture_unshared` (perception) | Kept, not reviewed further | Outside the W10 list. The `perception-titlebar-churn` and `perception-fixture-diagnostics` suites parse them. |

The two `e2e/native-actions-case-35-*.ts` files stay. They are case 35 itself, an action that
opens a sheet and lists its controls, plus a test-side WindowServer probe that ships nowhere. The
case no longer reads the removed field.
