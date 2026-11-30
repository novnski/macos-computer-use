# Offline Rust cutovers, 30 November 2026

The run started at 01:29:22 EET from `0c2581985815fa7420a1e87e0fd163586de419cc`. The selected feature commit is `7c53693bd567918a40ed1f20babb84613f2cc9d9`. Six TypeScript paths were deleted and two TypeScript bridges were added. The tracked JavaScript and TypeScript inventory fell from **699 to 695**. The four complete cutovers are a parked test runner, an offline command frontend, a held-image validator and a harness build-identity verifier. One deletion moved ordered fixture data to JSON and one replaced the adapter's validator with a partially native implementation.

| Original path | Caller and outcome |
| --- | --- |
| `e2e/workflow-benchmark.ts` | The parked registry row runs the new Rust regression. It checks the plan, exclusions and eight synthetic spend policies and catches a deliberately wrong remaining budget. Its public plan, task-list, orchestrator and disposable runner still use Bun. |
| `eval/lib/runner-commands.ts` | The public `tasks` and `spend` routes call `mcu-dev eval-runner ROOT tasks\|spend [arguments...]`. New argument handling, defaults, family selection, formatting and exit handling use the task and ledger backends from the pilot. They share the existing child environment allowlist. |
| `src/images.ts` | Seven existing callers use `e2e/image-validate.ts` to pass an already-held buffer and its length to Rust. The four-format reader came from a previously tested checkpoint. This run added the pipe, completed the public cutover and exercised 17 previously untested rejection reasons. |
| `e2e/rust-build-identity.ts` | Four harnesses use two typed exports from `e2e/rust-environment.ts`. The new Rust verifier checks the canonical worker, signature, manifests, alias and digests. The digest and product-selection callers retain their existing interfaces. |
| `eval/lib/adapter-schema.ts` | The real adapter dry-run validates its translated samples in one native request against the shipped schemas. The new `eval/lib/schema-check.ts` bridge preserves JavaScript UTF-16 and supplies RegExp answers for unsupported native patterns. This is partial coverage of the generic validator. |
| `e2e/fixtures/public-tool-profiles.ts` | The profile check reads the same 16 ordered names from `public-core-tool-names.json`. This is a data migration. |

Two additional changes have zero whole-file credit. `e2e/perf-gate.ts` still provides the public interface while Rust compares saved benchmark results. The caller supplies engine-dependent sort order for malformed lists. The existing native catalog loaders now preserve lone UTF-16 halves and nested object order on the public loader path. Catalog comparisons normalize parser-specific error detail. Standalone macOSWorld input was the authentic `e2ca8334` snapshot, and MacArena was `dcdc7d36`.

## Verification

The exact feature tree passed the guarded developer build, workspace Clippy, formatting, `mcu-dev check` and `mcu-dev check-eval`. The two selected guest tickets bind the source, driver, inputs and exported files. Counts below are per lane.

| Ticket | What the guest checked |
| --- | --- |
| `selected-public` | Adapter 58 checks, saved benchmark gate 105, tasks/spend 56, profile fixture 45, CLI help/usage 4. Catalog loaders matched in all 16 comparisons and passed all 46 independent expectations on each side. The public adapter processed 652 tasks. Across 51 action samples it recorded 27 mapped, seven approximate, four controls and 13 unmapped. All 84 emitted calls validated. The no-flag public task list found 49 MacArena tasks and selected 48. |
| `selected-package` | Harness identity 27 checks, parked workflow suite 20, held images 30 paired inputs plus eight direct pipe cases. The real 256×256 PNG came from the shipped app icon. Package verification ran the existing 81-check surface probe and 29 enclosing checks, including official `package-identity`, three public catalog profiles, CLI help and three disposable package refusals. |

The package was the previously verified arm64 development artifact built at `f727dc0b`, SHA-256 `7679edf34755f76c0f5957628a22a74a71068e53627ff0e1b4c9187e82df3b53`. The selected driver checked that artifact. The production crate sources and product build inputs used for this comparison were unchanged. Signing, installed-worker acceptance, upgrade/rollback and the complete ordinary matrix remain open. Of 101 frozen ordinary suites, 77 invoke Bun directly and two native registrations still depend on Bun subjects.

The final driver's `plan --all` selected the 101 original ordinary suites in their frozen order. This is selection evidence. The ordinary execution matrix and the signing gate are still open. The signing-identity inventory at launch was zero.

The action-statistics port remains local at `d4ffb7d8`. A failed driver call can leave its saved samples paired with the previous summary. The shipped path computes the current summary before invoking the report driver. The legacy baseline verifier also remains in TypeScript because its source is staged into the older guest.

## Timing and closure

The first source push was at 01:41:26 EET, 12m 04s after launch. `1143c845` landed at 01:54:23 and `9628f418` at 02:05:32. The final feature push was at 02:12:30, 43m 08s from launch, or **10m 47s per complete implementation cutover** including discovery, compilation, retries and review fixes. Two cutovers used newly written Rust implementations (the parked suite and identity verifier). The command frontend added new Rust around previously shipped backends. The held-image path reused a staged Rust reader and added the checked pipe and live caller integration.

One guest session recorded 21 tickets, 14 passed and seven failed. It stopped at 02:12:02 EET. The shutdown readback at 02:12:03 found zero running VMs or Tart run processes and an absent workflow lease. The session exit was 1 because it retained failed attempts. Eight isolated coding owners completed their work on Claude Opus 5.5 with xhigh selected. Their 30 recorded provider turns include follow-ups. Each worktree was clean and each owner had zero active or background tasks at handoff.

## Evidence and replay

The evidence root on the verification Mac is `/Volumes/iulianT7/workspace/artifacts/mcu-compact-rust-migration/run-20261130-012922`. It contains the per-ticket attestations under `receipts/`, the immutable input kits under `integration/guest-hooks/`, and `integration/worker-evidence.json`. The full index is `run-summary.json`, SHA-256 `bd3852db2deb263f3a0743b05063f593fe80a3602b1a738bbd8bf149ba27af14`. The audit verified the hook pins, shutdown records and 883 distinct exported file objects, including retained failures. The attestations for `selected-public` and `selected-package` hash to `638ad62ad5440b4ba67cc5fe5cb8764db87596652cfb4f667a0a3761eee38cf2` and `4e0e352434a32d6533a56b48dbfb67ad571ab7a0832c001e2fa65a31dad7bbe9`. The selection-only plan is `parent/selected-final-plan.json`, SHA-256 `41d76188338154321462ad0fdbf1d6c2f79b7e6526ff8b6c13ea69ce2e4ed95c`.

From the evidence root, read the two selected exports and prepare their exact kits in a fresh private queue:

```sh
python3 integration/read-lanes.py selected-public W04 W11 W09 W13 P0 CLI
python3 integration/read-lanes.py selected-package PKG W15 W12 W03
python3 integration/prepare-replay.py /private/tmp/mcu-hour-replay selected-public selected-package
```

From a clean checkout with the project's normal prerequisites and the managed guest stopped, run `/private/tmp/mcu-hour-replay/integration/session.sh /private/tmp/mcu-hour-replay/builds`. The controller takes the ordinary lease, runs the queued checks, exports the results and stops the guest. The replay preparation and its missing-ticket refusal were exercised on the host.
