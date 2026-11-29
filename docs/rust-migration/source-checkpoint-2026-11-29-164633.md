# Pending native migration source · 29 November 2026

This checkpoint includes the Rust implementations listed below. Their existing developer and ordinary-suite entry points remain active. Keep each original live path until its replacement has passed the frozen assertions and a separate cutover review. The tracker records verified ports independently.

The fixed comparison commit is `c65e63eed0bfa68a1fee27ec283e65c6a197c31e`. The artifact root is `/Volumes/iulianT7/workspace/artifacts/mcu-compact-rust-migration/run-20261129-164633`. Each evidence folder in this table is relative to its `workers/` directory. Source files use the named module and its same-named subdirectory, where present.

| Candidate | Worker commit | Module | Files | Evidence state | Working evidence |
|---|---|---|---:|---|---|
| Workflow maintenance runner | `4a8e31a9410f9a9bfb6f746f1ead07763dd0c1df` | `crates/mcu-e2e/src/workflow_maintenance` | 8 | Initial 8eb9af88 matched 26 guest records; this later consumer requires suite-command. | `W02/suite-render/` |
| Suite command and deadline rendering | `10fafbfe93d979b04bdd4a6fc097445e6725e4a0` | `crates/mcu-dev/src/suite_command` | 1 | Compiled with temporary wiring. Registry and coordinator call sites still use the maintained source. | `W02/suite-render/` |
| Workflow lease recovery | `41bbcd99a5d0366d9e0b1f54b5c2ab654905cbc7` | `crates/mcu-dev/src/vm_recover` | 1 | Compiled with temporary wiring. Real crash-recovery fixture acceptance remains. | `W03/recovery/` |
| Workflow coordinator runner | `3b41485df20af2453a060b97bbb784b1126a17bc` | `crates/mcu-e2e/src/workflow_coordinator` | 2 | All 45 pre-retirement rows matched on 1a6b2c32. The live ordinary entry still uses Bun. | `W04/kit-v2/` |
| Marks child supervision | `c8489989db31ee093094341ef5fd087aebe14a60` | `crates/mcu-dev/src/marks_child` | 3 | Compiled with temporary wiring; process lifecycle and cancellation cases remain. | `W04/marks-child/` |
| VM stop | `13ff6ef5904e8f09d1e0cc84fefc2dcf26292f97` | `crates/mcu-dev/src/vm_stop` | 1 | Operator stop remains with the existing coordinator. | `W05/stop/` |
| Evaluation round reporting | `8cab0729f4ae488da7c29a4a059f18b46e3be8f1` | `crates/mcu-dev/src/eval_report` | 5 | Compiled; the existing report remains live pending its paired guest comparison. | `W06/` |
| Offscreen design rendering | `3c206ca7e9ae67f683c7bfac789fc9317e854ae1` | `crates/mcu-dev/src/design_render` | 1 | Compiled; gallery, icons and locale comparisons require the guest. | `W07/` |
| Release performance staging | `7c4c440f0bf6e63188b9355456e6ac842727704b` | `crates/mcu-dev/src/performance_staging` | 4 | Compiled; source, receipts, signature and file-hash comparisons remain. | `W07/perf-staging/` |
| Window wait and explicit expiry | `9a3d21e58cfd8e1285d2809a448b03fd907d2e1e` | `crates/mcu-e2e/src/start_window_wait` | 4 | Compiled with temporary wiring. The ordinary and explicit classifications are preserved. | `W08/window-wait/` |
| Per-app intervention | `0bf71eb3143a7194f83cb7bf83a6d95e6797d5ea` | `crates/mcu-e2e/src/intervention` | 2 | Compiled with temporary wiring; original fixture and refusal checks remain live. | `W08/intervention/` |
| Scroll routing | `e419d1e730c1740a6a950b1f600aefc398a61d5d` | `crates/mcu-e2e/src/scroll_routing` | 4 | Compiled with temporary wiring; scroll direction, repairs and cancellation require guest proof. | `W09/scroll/` |
| VM help and argument classification | `73552129e6042df7e1ba7a230075757c008c745a` | `crates/mcu-dev/src/vm_help` | 1 | Compiled; the coordinator still owns the public help path. | `W10/proof-vm-help/` |
| Perception fingerprint | `e8e6d9608e752ceffd592f818dad6e34b2f750eb` | `crates/mcu-e2e/src/perception_fingerprint` | 5 | Compiled at the E2E crate. Worker staging and integration with the shared reply bound remain. | `W10/fingerprint/` |

The runner for workflow maintenance depends on the candidate suite command. Its earlier comparison used the previous implementation of that consumer. The approved lifecycle, drag-slider and observe ports use the central driver’s worker selection where applicable. The slider version with its own selector and the install launcher that restored an entire kernel-recorded environment are superseded. The public install path preserves the caller’s text-encoding variable and inherits its other live environment.

All entries above are unregistered at this checkpoint. Their worker branches and subsequent comparison candidates are local evidence of preparation. Build and guest receipts for any later cutover must identify the exact integrated commit.

## Subsequent integration

The suite command now has its native deadline-policy accessor in `suite_timeout.rs`. The existing `suite-limits` command uses the same validation and output. The pending fingerprint runner now opts into the same bounded 10 MiB client reply size as the frozen SDK and the accepted observation runner. Its worker staging callback and guest comparison remain open.

The live workflow-maintenance runner uses the consumer that passed its frozen 26-record comparison. The later consumer that invokes the provisional native suite command is preserved in the preceding source checkpoint, together with the renderer source, pending a separate caller cutover.
