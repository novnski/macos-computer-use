pub(super) const USAGE: &str = "mcu-dev build\n\
mcu-dev action-report | capture-report | eval-catalog | eval-selection | eval-spend | eval-task-list (JSON request on stdin)\n\
mcu-dev eval-runner ROOT tasks|spend [arguments...]\n\
mcu-dev eval-iteration plan | analyze | events | status | commands [options]\n\
mcu-dev eval-report --round NAME --out DIR [--previous REPORT] RUN_DIR...\n\
mcu-dev build-support [--prepare-previous REF]\n\
mcu-dev install-local --source-checkout ROOT --caller-cf-user-text-encoding absent|set VALUE [installer arguments]\n\
mcu-dev cargo --source-checkout ROOT -- [Cargo command]\n\
mcu-dev verify-predecessor-archive REF APP RECEIPT\n\
mcu-dev app [--out APP] [--skip-build]\n\
mcu-dev stage-clipboard-fixture --arch arm64|x86_64\n\
mcu-dev build-fixtures [--stage] [--target TRIPLE]\n\
mcu-dev preparation inputs|capture|seal|reuse|last-result (JSON request on stdin)\n\
mcu-dev plan [--base COMMIT] [--crate CRATE | --suite NAME | --all] [--prepared RECEIPT]\n\
mcu-dev contract --check | --write\n\
mcu-dev architecture [--check | --modules]\n\
mcu-dev check-installed-worker --app PATH\n\
mcu-dev check-staged-size\n\
mcu-dev check | check-source | check-eval | format\n\
mcu-dev suite-command render|seconds|registry [arguments]\n\
mcu-dev suite-timeout SECONDS SUITE COMMAND | suite-limits | suite-descendants PID\n\
mcu-dev stage-guest-helper | guest-helper ROLE SOURCE EVENTS\n\
mcu-dev setup-preview --check\n\
mcu-dev check-sources\n\
mcu-dev check-catalog [--report | --expected]\n\
mcu-dev release --skip-build --test-package --candidate APP [--out DIR]\n\
mcu-dev package-identity APP [--dmg-payload APP] [--npm-payload APP]\n\
mcu-dev measure-interaction --fixture-state PATH --evidence PATH\n\
mcu-dev e2e rust-telemetry-offline [--artifact DIR] | rust-distribution-installers | cli-install-refusals | rust-scroll-routing | rust-observe | rust-engine-lifecycle | rust-drag-slider | rust-operator-state | rust-foreground-policy | workflow-maintenance | vm-workflow [--artifacts-only] | rust-actions | rust-press | rust-read-budget | rust-values | rust-select-text | rust-insert-text | rust-protected-target | rust-blocklist | rust-distractions | rust-lookalikes | rust-web-lookalikes | build-accounting | benchmark-iteration | workflow-prepared | workflow-benchmark | rust-foundation | retained-contracts [--only SUITE]\n\
mcu-dev verify-native --evidence PATH\n\
mcu-dev artifacts policy | limit NAME | mark PATH | metadata PATH | preflight ROOT | session-preflight ROOT | verify RUN | export SOURCE RUN | restore MANIFEST NEW_DIR | acknowledge SOURCE MANIFEST | guest-api\n\
mcu-dev vm bench [VM] --plan [benchmark options]\n\
mcu-dev vm maintain [--plan | --worktree PATH | --retire PATH --approved-sha256 DIGEST]\n\
mcu-dev performance-stage --guest-root PATH [--include-performance] | --cleanup DIRECTORY\n\
mcu-dev vm help | status | prepare | check | stop | recover | rescue-artifacts | check-storage | check-target VM | verify --plan [selection options] | suite-map [--all]\n\
mcu-dev vm-report DIRECTORY\n\
mcu-dev snapshot\n\
All commands accept --source-checkout PATH.";
