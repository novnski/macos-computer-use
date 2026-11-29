//! `vm bench … --plan`: the benchmark plan printed before any boot or spend. Arguments, refusals
//! and the printed JSON follow `scripts/vm.ts` and `benchmarkPlan` in
//! `scripts/workflow-benchmark.ts`. A benchmark without `--plan` stays with the session
//! coordinator: nothing here starts a guest, takes the lease, reads a credential or spends.
use super::eval_report::{js_number, js_number_text};
use anyhow::{Context, Result, bail, ensure};
use serde::Serialize;
use serde_json::value::RawValue;
use std::env;

const FAMILIES: [&str; 3] = ["macarena", "macosworld-port", "osworld-port"];

// Field order is the key order of the coordinator's plan. Absent values are omitted.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Plan {
    vm: String,
    families: Vec<String>,
    max_usd: Box<RawValue>,
    args: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    resume: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    baseline_root: Option<String>,
    runtime: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    prepared_receipt: Option<String>,
}

/// Node's `path.resolve` for one argument: absolute against the working directory, with `.`,
/// `..` and repeated or trailing separators removed. Links are not followed.
fn resolve(path: &str) -> Result<String> {
    let base = if path.starts_with('/') {
        String::new()
    } else {
        let directory = env::current_dir()?;
        directory
            .to_str()
            .context("the working directory is not UTF-8")?
            .to_owned()
    };
    let mut parts = Vec::new();
    for part in base.split('/').chain(path.split('/')) {
        match part {
            "" | "." => {}
            ".." => {
                parts.pop();
            }
            name => parts.push(name),
        }
    }
    Ok(format!("/{}", parts.join("/")))
}

/// An option's path value: present, not empty and not another option.
fn path(value: Option<&String>) -> Option<&String> {
    value.filter(|path| !path.is_empty() && !path.starts_with("--"))
}

/// Print the plan for `args`, the words after `bench`. `version` is the managed VM version.
pub(super) fn run(version: &str, args: &[String]) -> Result<()> {
    // The first word names the VM unless it is an option.
    let (name, mut rest) = match args.split_first() {
        Some((first, rest)) if !first.starts_with("--") => (first.as_str(), rest.to_vec()),
        _ => (version, args.to_vec()),
    };
    let mut prepared_receipt = None;
    if let Some(index) = rest.iter().position(|arg| arg == "--prepared") {
        let receipt = path(rest.get(index + 1))
            .filter(|_| rest.iter().rposition(|arg| arg == "--prepared") == Some(index))
            .context("--prepared requires one preparation receipt path")?;
        prepared_receipt = Some(resolve(receipt)?);
        rest.drain(index..index + 2);
    }
    let short = name.strip_prefix("mcu-macos-").unwrap_or(name);
    ensure!(
        short == version,
        "Unmanaged VM {name}. Use one of {version}; duplicate/golden/feature VMs are forbidden."
    );

    let (mut families, mut forwarded) = (Vec::new(), Vec::new());
    let (mut approved, mut cap, mut resume, mut baseline_root) = (false, None, None, None);
    let mut words = rest.iter();
    while let Some(arg) = words.next() {
        match arg.as_str() {
            "--plan" => {}
            "--approved" => approved = true,
            "--suite" => {
                // A missing name reads as the coordinator's `undefined`.
                let family = words.next().map_or("undefined", String::as_str);
                ensure!(
                    FAMILIES.contains(&family),
                    "Unknown benchmark family {family}"
                );
                ensure!(
                    !families.iter().any(|chosen| chosen == family),
                    "Duplicate benchmark family {family}"
                );
                families.push(family.to_owned());
            }
            "--max-usd" => {
                ensure!(cap.is_none(), "Specify one aggregate --max-usd cap");
                // `Number(value)`: a missing or malformed value is not a number.
                cap = Some(words.next().map_or(f64::NAN, |text| js_number(text)));
            }
            "--resume" => {
                let directory = path(words.next())
                    .filter(|_| resume.is_none())
                    .context("--resume requires one run directory")?;
                resume = Some(resolve(directory)?);
            }
            "--baseline-root" => {
                let root = path(words.next())
                    .filter(|_| baseline_root.is_none())
                    .context("--baseline-root requires one preserved root")?;
                let root = resolve(root)?;
                forwarded.extend(["--baseline-root".to_owned(), root.clone()]);
                baseline_root = Some(root);
            }
            "--out" | "--lab" => bail!("{arg} is managed by the VM benchmark session"),
            _ => forwarded.push(arg.clone()),
        }
    }
    let cap = cap
        .filter(|cap| approved && cap.is_finite() && *cap > 0.0)
        .context("Benchmark requires --max-usd <positive dollars> and --approved before boot")?;
    ensure!(
        resume.is_none() || families.len() <= 1,
        "Resume one benchmark family at a time; batch receipts are independent"
    );
    // Only the plan is native. A real benchmark boots, leases and spends under the coordinator.
    ensure!(
        rest.iter().any(|arg| arg == "--plan"),
        "vm bench without --plan belongs to the session coordinator"
    );
    if families.is_empty() {
        families.push(FAMILIES[0].to_owned());
    }
    let plan = Plan {
        vm: format!("mcu-macos-{short}"),
        families,
        max_usd: RawValue::from_string(js_number_text(cap))?,
        args: forwarded,
        resume,
        runtime: if baseline_root.is_some() {
            "legacy-baseline"
        } else {
            "rust"
        },
        baseline_root,
        prepared_receipt,
    };
    println!("{}", serde_json::to_string_pretty(&plan)?);
    Ok(())
}
