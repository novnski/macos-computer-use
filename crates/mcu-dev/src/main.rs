mod action_report;
mod architecture;
mod artifact_capacity;
mod build_process;
mod build_targets;
mod capture_report;
mod check_catalog;
mod check_sources;
mod clipboard_fixture;
mod contract;
mod eval_catalog;
mod eval_iteration;
mod eval_report;
mod eval_selection;
mod eval_spend;
mod eval_task_list;
mod guest_distribution;
mod guest_helper;
mod historical_inventory;
mod host_checks;
mod host_tools;
mod install_local;
mod interaction;
mod inventory;
mod macho;
mod module_graph;
mod offline_data;
mod package;
mod performance_staging;
mod predecessor_archive;
mod predecessor_source;
mod preparation;
mod preparation_inputs;
mod product_build;
mod provenance;
mod release;
mod resources;
mod selection;
mod suite_command;
mod suite_timeout;
mod support_build;
mod upgrade_inputs;
mod verify_native;
mod verify_plan;
mod vm_artifact_rescue;
mod vm_bench_plan;
mod vm_help;
mod vm_lease;
mod vm_maintain;
mod vm_plan;
mod vm_prepare;
mod vm_recover;
mod vm_report;
mod vm_result_log;
mod vm_stop;
mod vm_storage;

use anyhow::{Context, Result, bail, ensure};
use std::{env, path::PathBuf};

const USAGE: &str = "mcu-dev build\n\
mcu-dev action-report | capture-report | eval-catalog | eval-selection | eval-spend | eval-task-list (JSON request on stdin)\n\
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
mcu-dev e2e rust-telemetry-offline [--artifact DIR] | rust-distribution-installers | cli-install-refusals | rust-scroll-routing | rust-observe | rust-engine-lifecycle | rust-drag-slider | rust-operator-state | rust-foreground-policy | workflow-maintenance | vm-workflow [--artifacts-only] | rust-actions | rust-press | rust-read-budget | rust-values | rust-select-text | rust-insert-text | rust-protected-target | rust-blocklist | rust-distractions | rust-lookalikes | rust-web-lookalikes | build-accounting | benchmark-iteration | workflow-prepared | rust-foundation | retained-contracts [--only SUITE]\n\
mcu-dev verify-native --evidence PATH\n\
mcu-dev artifacts policy | limit NAME | mark PATH | metadata PATH | preflight ROOT | session-preflight ROOT | verify RUN | export SOURCE RUN | restore MANIFEST NEW_DIR | acknowledge SOURCE MANIFEST | guest-api\n\
mcu-dev vm bench [VM] --plan [benchmark options]\n\
mcu-dev vm maintain [--plan | --worktree PATH | --retire PATH --approved-sha256 DIGEST]\n\
mcu-dev performance-stage --guest-root PATH [--include-performance] | --cleanup DIRECTORY\n\
mcu-dev vm help | status | prepare | check | stop | recover | rescue-artifacts | check-storage | check-target VM | verify --plan [selection options] | suite-map [--all]\n\
mcu-dev vm-report DIRECTORY\n\
mcu-dev snapshot\n\
All commands accept --source-checkout PATH.";

fn run() -> Result<()> {
    if env::args_os().nth(1).as_deref() == Some(std::ffi::OsStr::new("cargo")) {
        let args: Vec<_> = env::args_os().skip(2).collect();
        ensure!(
            args.len() >= 3 && args[0] == "--source-checkout" && args[2] == "--",
            "usage: mcu-dev cargo --source-checkout ROOT -- [Cargo command]"
        );
        std::process::exit(mcu_cargo::dispatch(
            std::path::Path::new(&args[1]),
            &args[3..],
        ));
    }
    let mut args = env::args().skip(1);
    let Some(command) = args.next() else {
        println!("{USAGE}");
        return Ok(());
    };
    // Suite names and shell commands are positional, even when they look like driver flags.
    if command == "suite-command" {
        return suite_command::run(&args.collect::<Vec<_>>());
    }
    if command == "suite-timeout" {
        std::process::exit(suite_timeout::run(&args.collect::<Vec<_>>())?);
    }
    // Installer arguments are opaque, even when they look like driver flags.
    if command == "install-local" {
        std::process::exit(install_local::dispatch(
            &env::args_os().skip(2).collect::<Vec<_>>(),
        )?);
    }
    if command == "guest-helper" {
        let result = guest_helper::run(&args.collect::<Vec<_>>());
        if let Some(code) = build_process::cancellation() {
            std::process::exit(code);
        }
        return result;
    }
    if let Some(operation) = offline_data::command(&command) {
        ensure!(
            args.next().is_none(),
            "{command} takes one JSON request on stdin"
        );
        if let Err(error) = offline_data::run(operation) {
            eprintln!("{error:#}");
            std::process::exit(1);
        }
        return Ok(());
    }
    if command == "eval-iteration" {
        std::process::exit(eval_iteration::run(&args.collect::<Vec<_>>()));
    }
    if command == "eval-report" {
        let raw: Vec<_> = args.collect();
        let (root, report_args) = match raw.as_slice() {
            [flag, path, tail @ ..] if flag == "--source-checkout" => (PathBuf::from(path), tail),
            other => (env::current_dir()?, other),
        };
        let code = eval_report::run(&root.canonicalize()?, report_args)?;
        if code != 0 {
            std::process::exit(code);
        }
        return Ok(());
    }
    let mut root = None;
    let mut rest = Vec::new();
    while let Some(arg) = args.next() {
        if arg == "--source-checkout" {
            ensure!(root.is_none(), "duplicate --source-checkout");
            let path = args
                .next()
                .filter(|path| !path.starts_with("--"))
                .context("--source-checkout requires a path")?;
            root = Some(PathBuf::from(path));
        } else {
            rest.push(arg);
        }
    }
    let root = root.unwrap_or(env::current_dir()?).canonicalize()?;
    match command.as_str() {
        "artifacts" => artifact_capacity::run(&rest),
        "vm" => {
            if rest.first().is_some_and(|s| {
                matches!(
                    s.as_str(),
                    "status" | "check-storage" | "check-target" | "maintain" | "recover"
                )
            }) {
                build_process::install_signals()?;
            }
            // Native-only subcommands are outside the frozen entry's contract.
            let native_only = rest.first().is_some_and(|s| {
                matches!(s.as_str(), "check-storage" | "check-target" | "suite-map")
            });
            if !native_only && let Some(handled) = vm_help::run(&rest) {
                return handled;
            }
            let result = vm_plan::run(&root, &rest);
            if let Some(code) = build_process::cancellation() {
                std::process::exit(code);
            }
            result
        }
        "vm-report" if rest.len() == 1 => {
            let code = vm_report::run(std::path::Path::new(&rest[0]))?;
            if code != 0 {
                std::process::exit(code.into());
            }
            Ok(())
        }
        "suite-limits" if rest.is_empty() => suite_timeout::limits(),
        "suite-descendants" if rest.len() == 1 => suite_timeout::list(&rest[0]),
        "check" | "check-source" | "check-eval" | "format" | "setup-preview" => {
            let result = host_checks::run(&root, &command, &rest);
            if let Some(code) = build_process::cancellation() {
                std::process::exit(code);
            }
            let code = result?;
            if code != 0 {
                std::process::exit(code);
            }
            Ok(())
        }
        "check-staged-size" if rest.is_empty() => {
            let code = mcu_staged_size::run(&root);
            if code != 0 {
                std::process::exit(code);
            }
            Ok(())
        }
        "build" if rest.is_empty() => {
            let result = product_build::run(&root);
            if let Some(code) = build_process::cancellation() {
                std::process::exit(code);
            }
            let code = result?;
            if code != 0 {
                std::process::exit(code);
            }
            Ok(())
        }
        "verify-predecessor-archive" if rest.len() == 3 => {
            let commit = provenance::comparison_commit(&root, &rest[0])?;
            println!(
                "{}",
                predecessor_archive::verify(
                    &root,
                    &commit,
                    std::path::Path::new(&rest[1]),
                    std::path::Path::new(&rest[2])
                )?
            );
            Ok(())
        }
        "build-support" => {
            let previous = match rest.as_slice() {
                [] => None,
                [flag, r] if flag == "--prepare-previous" => Some(r.as_str()),
                _ => bail!("usage: mcu-dev build-support [--prepare-previous REF]"),
            };
            build_process::install_signals()?;
            let result = support_build::run(&root, previous);
            if let Some(code) = build_process::cancellation() {
                std::process::exit(code);
            }
            let code = result?;
            if code != 0 {
                std::process::exit(code);
            }
            Ok(())
        }
        "app" => {
            let mut args = rest.iter();
            let mut out = None;
            let mut skip = false;
            while let Some(arg) = args.next() {
                match arg.as_str() {
                    "--skip-build" => skip = true,
                    "--out" => {
                        out = Some(PathBuf::from(args.next().context("--out requires a path")?))
                    }
                    _ => bail!("Unknown build option {arg}"),
                }
            }
            contract::run(&root, false)?;
            package::build(&root, out.as_deref(), skip)
        }
        "stage-clipboard-fixture" if rest.len() == 2 && rest[0] == "--arch" => {
            println!(
                "{}",
                serde_json::to_string(&clipboard_fixture::stage(&root, &rest[1])?)?
            );
            Ok(())
        }
        "build-fixtures" => {
            let mut args = rest.as_slice();
            let stage = args.first().is_some_and(|arg| arg == "--stage");
            if stage {
                args = &args[1..];
            }
            let target = match args {
                [] => None,
                [flag, target]
                    if flag == "--target"
                        && matches!(
                            target.as_str(),
                            "aarch64-apple-darwin" | "x86_64-apple-darwin"
                        ) =>
                {
                    Some(target.as_str())
                }
                _ => bail!(
                    "usage: mcu-dev build-fixtures [--stage] [--target aarch64-apple-darwin|x86_64-apple-darwin]"
                ),
            };
            let fixtures = build_targets::build_fixtures(&root, target)?;
            if stage {
                macho::stage_fixtures(&root, target, fixtures)
            } else {
                println!("{}", serde_json::to_string(fixtures)?);
                Ok(())
            }
        }
        "preparation" if rest.len() == 1 => {
            let result = preparation::run(&root, &rest[0]);
            if let Some(code) = build_process::cancellation() {
                std::process::exit(code);
            }
            result
        }
        "plan" => {
            let plan = selection::select(&root, &rest)?;
            println!("{}", serde_json::to_string_pretty(&plan)?);
            Ok(())
        }
        "snapshot" | "source" if rest.is_empty() => {
            let source = if command == "snapshot" {
                provenance::snapshot(&root)?
            } else {
                provenance::source(&root)?
            };
            println!("{}", serde_json::to_string(&source)?);
            Ok(())
        }
        "architecture" if rest.is_empty() || rest == ["--check"] || rest == ["--modules"] => {
            let graph = architecture::report(&root, !rest.is_empty(), rest == ["--check"])?;
            if rest != ["--check"] {
                println!("{}", serde_json::to_string_pretty(&graph)?);
            }
            Ok(())
        }
        "check-installed-worker" if rest.len() == 2 && rest[0] == "--app" => {
            macho::check_installed_worker(&PathBuf::from(&rest[1]))
        }
        "package-identity" => mcu_e2e::distribution_package::command(&rest),
        "release" => {
            let code = release::run(&root, &rest)?;
            if code != 0 {
                std::process::exit(code);
            }
            Ok(())
        }
        "check-catalog" if rest == ["--expected"] => {
            println!(
                "{}",
                serde_json::to_string(&check_catalog::expected(&root)?)?
            );
            Ok(())
        }
        "check-catalog" if rest.is_empty() || rest == ["--report"] => {
            check_catalog::run(&root, !rest.is_empty())
        }
        "measure-interaction"
            if rest.len() == 4 && rest[0] == "--fixture-state" && rest[2] == "--evidence" =>
        {
            interaction::run(
                std::path::Path::new(&rest[1]),
                std::path::Path::new(&rest[3]),
            )
        }
        "e2e"
            if rest
                .first()
                .is_some_and(|name| name == "retained-contracts") =>
        {
            let code = mcu_e2e::retained::run(&root, &rest[1..])?;
            if code != 0 {
                std::process::exit(i32::from(code));
            }
            Ok(())
        }
        "__build-accounting-writer" if rest.is_empty() => mcu_e2e::build_accounting::writer(),
        "e2e" if rest.len() == 1 && mcu_e2e::ax_suites::SUITES.contains(&rest[0].as_str()) => {
            mcu_e2e::ax_suites::run(&root, &rest[0])
        }
        "e2e" if rest == ["vm-workflow", "--artifacts-only"] => {
            build_process::install_signals()?;
            let result = mcu_e2e::vm_workflow_artifacts::run(&root, |cmd| {
                let output = build_process::capture(cmd, Some(std::time::Duration::from_secs(10)))?;
                ensure!(!output.exceeded, "artifact CLI output exceeded its bound");
                Ok((
                    output.code,
                    String::from_utf8([output.stdout, output.stderr].concat())?,
                ))
            });
            if let Some(code) = build_process::cancellation() {
                std::process::exit(code);
            }
            result
        }
        "e2e" if rest == ["workflow-maintenance"] => mcu_e2e::workflow_maintenance::run(&root),
        "e2e" if rest == ["vm-workflow"] => {
            build_process::install_signals()?;
            let result = mcu_e2e::workflow_coordinator::run(
                &root,
                |cmd, limit| {
                    let output = build_process::capture(cmd, Some(limit))?;
                    ensure!(!output.exceeded, "workflow CLI output exceeded its bound");
                    Ok((
                        output.code,
                        String::from_utf8_lossy(&[output.stdout, output.stderr].concat())
                            .into_owned(),
                    ))
                },
                None,
            );
            if let Some(code) = build_process::cancellation() {
                std::process::exit(code);
            }
            result
        }
        "e2e" if rest == ["rust-operator-state"] => {
            mcu_e2e::operator_state::run(&root, inventory::suite_worker)
        }
        "e2e" if rest == ["rust-foreground-policy"] => {
            mcu_e2e::foreground_policy::run(&root, inventory::suite_worker)
        }
        "e2e" if rest == ["rust-engine-lifecycle"] => {
            mcu_e2e::engine_lifecycle::run(&root, inventory::suite_worker)
        }
        "e2e" if rest == ["rust-drag-slider"] => {
            mcu_e2e::drag_slider::run_with_worker(&root, inventory::suite_worker)
        }
        "e2e" if rest == ["rust-telemetry-offline"] => mcu_e2e::telemetry::run(&root),
        "e2e"
            if rest.len() == 3
                && rest[0] == "rust-telemetry-offline"
                && rest[1] == "--artifact" =>
        {
            mcu_e2e::telemetry::run_in(&root, std::path::Path::new(&rest[2]))
        }
        "e2e" if rest == ["rust-observe"] => mcu_e2e::observe::run(&root),
        "e2e" if rest == ["cli-install-refusals"] => {
            mcu_e2e::interface::run_install_refusals(&root)
        }
        "e2e" if rest == ["rust-distribution-installers"] => {
            mcu_e2e::interface::run_installers(&root)
        }
        "e2e" if rest == ["rust-scroll-routing"] => {
            mcu_e2e::scroll_routing::run(&root, inventory::suite_worker)
        }
        "e2e" if rest == ["benchmark-iteration"] => mcu_e2e::benchmark_iteration::run(&root),
        "e2e" if rest == ["build-accounting"] => mcu_e2e::build_accounting::run(&root),
        "e2e" if rest == ["workflow-prepared"] => mcu_e2e::workflow_prepared::run(&root),
        "e2e" if rest == ["workflow-benchmark"] => mcu_e2e::workflow_benchmark::run(&root),
        "e2e" if rest == ["rust-foundation"] => mcu_e2e::foundation::run(&root),
        "verify-native" if rest.len() == 2 && rest[0] == "--evidence" => {
            verify_native::run(&root, std::path::Path::new(&rest[1]))
        }
        "stage-guest-helper" if rest.is_empty() => guest_distribution::stage_helper(&root),
        "guest-distribution" if rest.len() == 2 && rest[0] == "--session" => {
            guest_distribution::run(&root, std::path::Path::new(&rest[1]))
        }
        "check-sources" if rest.is_empty() => check_sources::run(&root),
        "performance-stage" => performance_staging::run(&root, &rest),
        "verify-plan" if rest.len() == 2 && rest[0] == "--evidence" => {
            verify_plan::run(&root, std::path::Path::new(&rest[1]))
        }
        "contract" => {
            ensure!(
                rest.len() == 1 && matches!(rest[0].as_str(), "--check" | "--write"),
                "usage: mcu-dev contract --check | --write"
            );
            contract::run(&root, rest[0] == "--write")
        }
        "help" | "--help" | "-h" => {
            println!("{USAGE}");
            Ok(())
        }
        _ => bail!("{USAGE}"),
    }
}

fn main() -> std::process::ExitCode {
    match run() {
        Ok(()) => std::process::ExitCode::SUCCESS,
        Err(error) => {
            eprintln!("mcu-dev: {error:#}");
            std::process::ExitCode::FAILURE
        }
    }
}
