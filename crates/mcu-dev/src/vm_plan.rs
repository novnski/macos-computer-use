//! Native VM coordinator commands.
use super::{provenance, selection, vm_storage};
use anyhow::{Context, Result, bail, ensure};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::{env, path::Path, process::Command};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct VmInputs {
    vm_version: String,
    guest_inputs: Vec<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Preview {
    #[serde(flatten)]
    selection: Value,
    source: Value,
    guest_inputs: Vec<String>,
    vm: String,
}

fn workflow_root(root: &Path) -> Result<std::path::PathBuf> {
    if let Some(path) = env::var_os("MCU_WORKFLOW_TEST_ROOT").filter(|v| !v.is_empty()) {
        ensure!(
            env::var("MACOS_COMPUTER_USE_E2E_VM").as_deref() == Ok("1") && {
                let r = Command::new("/usr/sbin/sysctl")
                    .args(["-n", "kern.hv_vmm_present"])
                    .env_remove("ANTHROPIC_API_KEY")
                    .output()?;
                r.status.success() && r.stdout.trim_ascii() == b"1"
            },
            "Workflow fixture override is guest-only"
        );
        Ok(Path::new(&path).canonicalize()?)
    } else {
        Ok(root.to_owned())
    }
}

fn inputs() -> Result<VmInputs> {
    Ok(serde_json::from_slice(include_bytes!(
        "../../../scripts/vm-suites.json"
    ))?)
}

fn preview(root: &Path, args: &[String]) -> Result<Preview> {
    let inputs = inputs()?;
    let mut options = args.to_vec();
    let mut version = inputs.vm_version.as_str();
    let requested;
    if let Some(index) = options.iter().position(|arg| arg == "--os") {
        requested = options
            .get(index + 1)
            .context("--os requires a managed VM version")?
            .clone();
        version = requested.strip_prefix("mcu-macos-").unwrap_or(&requested);
        ensure!(
            version == inputs.vm_version,
            "Unmanaged VM {requested}. Use one of {}; duplicate/golden/feature VMs are forbidden.",
            inputs.vm_version
        );
        options.drain(index..index + 2);
    }
    ensure!(
        options.iter().any(|arg| arg == "--plan"),
        "vm verify requires --plan for a read-only preview"
    );
    let mut selection = selection::select(root, &options)?;
    // The coordinator renders whole-number budgets as JSON integers.
    if let Some(cap) = selection["costCapUsd"].as_f64()
        && cap.fract() == 0.0
        && cap.abs() <= 9_007_199_254_740_991.0
    {
        selection["costCapUsd"] = (cap as i64).into();
    }
    Ok(Preview {
        selection,
        source: provenance::snapshot(root)?,
        guest_inputs: inputs.guest_inputs,
        vm: format!("mcu-macos-{version}"),
    })
}

pub(super) fn run(root: &Path, args: &[String]) -> Result<()> {
    match args.split_first() {
        Some((action, flags)) if action == "maintain" => {
            super::vm_maintain::run(&workflow_root(root)?, &inputs()?.vm_version, flags)
        }
        Some((action, flags)) if action == "stop" => {
            let code = super::vm_stop::run(&workflow_root(root)?, &inputs()?.vm_version, flags)?;
            if code != 0 {
                std::process::exit(code);
            }
            Ok(())
        }
        Some((action, flags)) if action == "rescue-artifacts" => {
            let code = super::vm_artifact_rescue::run(&inputs()?.vm_version, flags)?;
            if code != 0 {
                std::process::exit(code);
            }
            Ok(())
        }
        Some((action, [])) if action == "status" => {
            vm_storage::status(&workflow_root(root)?, &inputs()?.vm_version)
        }
        Some((action, [])) if action == "check-storage" => vm_storage::check(&workflow_root(root)?),
        Some((action, [])) if action == "recover" => super::vm_recover::run(),
        Some((action, flags)) if matches!(action.as_str(), "prepare" | "check") => {
            if !super::vm_prepare::run(&workflow_root(root)?, &inputs()?.vm_version, action, flags)?
            {
                std::process::exit(1);
            }
            Ok(())
        }
        // Only the plan is native: a benchmark that boots and spends stays with the coordinator.
        Some((action, flags)) if action == "bench" && flags.iter().any(|flag| flag == "--plan") => {
            workflow_root(root)?;
            super::vm_bench_plan::run(&inputs()?.vm_version, flags)
        }
        Some((action, [vm])) if action == "check-target" => {
            vm_storage::check_target(&inputs()?.vm_version, vm)
        }
        Some((action, flags)) if action == "verify" => {
            println!(
                "{}",
                serde_json::to_string_pretty(&preview(&workflow_root(root)?, flags)?)?
            );
            Ok(())
        }
        Some((action, flags)) if action == "suite-map" => {
            ensure!(
                flags.is_empty() || flags == ["--all"],
                "usage: mcu-dev vm suite-map [--all]"
            );
            selection::print_suite_map(!flags.is_empty())
        }
        _ => bail!(
            "usage: mcu-dev vm maintain [options] | status | recover | check-storage | check-target VM | verify --plan [selection options] | suite-map [--all]"
        ),
    }
}
