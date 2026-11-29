# Offline Rust migration throughput

Five verified replacements reached `origin/main` in **25m 54s**, or **5m 11s per replacement** including discovery, dispatch, build, guest tests, fixes and publication. The requested 3–4 minute pace was missed. Guest shutdown and final Git readback took the operational total to 28m 09s. The code range is `f2f33c8b..91953f9a`.

| Time since start | Main commit | Accepted scope |
|---|---|---|
| 20m 24s | `6f694e09` | The public offline spend command. The new ledger implementation reused earlier argument handling and fixture work. It passed 41 checks, including no-overwrite behavior. |
| 22m 46s | `c0725a35` | The public tasks command and its shared catalog/selection implementation. Task listing passed 26 checks, selection passed 84, and the loaders matched all 13 paired cases and 31 independent expectations on each side. The MacArena input held 421 real task files. |
| 25m 54s | `91953f9a` | Two modules that turn saved JSON into Markdown. Tests covered 17 action-report cases and 50 capture-report checks. A separate table-driven replay checked two hand-authored reports byte for byte and a malformed input. |

The five units comprise two existing executable **subcommands** and three **imported implementations**. The catalog loaders, selection, exclusions and file walk share one original module and receive one module credit. No entire executable TS entry file was retired. One TS report module was deleted and a shared TS-to-native bridge was added. Compatibility adapters remain. The tree still has 699 first-party JS/TS files, 24 native registrations and 79 Bun-dependent ordinary obligations. The schema validator has no accepted public cutover. The standalone macOSWorld loader used hand-computed fixtures; there was no authentic standalone checkout for that comparison.

## How to run the next batch

1. Select a family with one public caller or fixture setup and several **distinct live source files**. Before assigning work, name each old file, every retained caller, its Rust owner, and a positive and negative observation. Track whole-file retirements separately from subcommands, imported implementations and prior work. If the goal is fewer TS files, specify how the old path disappears without moving its logic into another TS file.
2. Give each coding owner a disjoint implementation. Keep shared dispatch and caller switching with one integrator. Start preparing the next family while the current one is under test. In this pilot the spend port landed independently while a property-order mismatch held the catalog.
3. Preflight the **actual packed inputs** on the host. The old kit omitted `workflow-plan.ts`. The eager-import check rejects that exact kit in about 0.3 seconds and accepts the corrected kit. It enumerates deferred imports separately. Dynamic data paths still need explicit fixtures. For JSON or Markdown, include nonalphabetic property order, empty data and a realistic rejection before the build.
4. Share an immutable driver build across ready ports. Under one guest lease, run the pinned original and the Rust-backed public caller on identical inputs. For data-only renderers the tested table runner accepts hashed inputs, independent golden bytes and a specific expected refusal. Preserve script-specific filesystem, exit-status or real fixture readbacks where those are part of the contract. Publish only the passing group and fetch its exact SHA.
5. Measure each batch from assignment and preparation through verified publication. At the measured 25m 54s batch duration, seven genuine completions would average 3m 42s and eight would average 3m 14s. Try eight independently retireable files per wave and measure two consecutive waves including startup and failures before treating that as a sustained rate. The two later pushes in this pilot were 2m 22s and 3m 08s apart because work overlapped.

At the pilot start, 642 of the 699 sources were under `e2e/`. Of the whole tree, 278 files were numbered cases or phases in 24 families. For data-only cases that share an oracle, use one typed Rust runner with separately named inputs and expected results. File naming alone cannot establish equivalence. Tests depending on live OS state retain their independent live readbacks.

## Evidence and reuse

The local artifact root is `/Volumes/iulianT7/workspace/artifacts/mcu-compact-rust-migration/throughput-20261130-004122`. Its `pilot-results.json` pins source mappings, timings and guest receipts (SHA-256 `7c3e26daf465560ee63894e78ec2eafad6567748d6e46e91e6f6c38b1e4533fb`). `workers/P0/fixtures` contains the exact table runner used in the guest. `parent/previous-run-timing.json` records the earlier 55m 30s to first push, 42-second median guest attempt and 27m 23s of failed attempt time with complete timestamps.

From the artifact root, run the static preflight against a packed offline CLI before submitting its guest ticket:

```sh
agent-python parent/preflight-archive.py kits/a-public-r2 frozen/eval/runner.ts native/eval/runner.ts
```

The original `kits/a-public` is the missing-import control. The preflight resolves bundled application source and external entry points without executing application code. The retained failed guest comparisons and the corrected runs remain in `receipts/`. This pilot closes no ordinary suite or release gate.
