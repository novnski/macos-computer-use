//! Native host checks, including the compilers for sources awaiting retirement.
use crate::{
    build_process,
    host_tools::{Tool, architecture},
};
use anyhow::{Context, Result, bail};
use serde::Deserialize;
use std::{env, fs, path::Path, process::Command};

const BIOME_PATHS: &[&str] = &[
    "src",
    "scripts",
    "e2e",
    "package.json",
    "tsconfig.json",
    "biome.json",
];
fn types(root: &Path, evaluation: bool) -> Result<i32> {
    let mut cmd = Command::new(Tool::Typescript.binary(root)?);
    cmd.current_dir(root);
    if evaluation {
        cmd.args(["-p", "eval"]);
    }
    build_process::run(cmd.arg("--noEmit"))
}
fn biome(root: &Path, write: bool, args: &[String]) -> Result<i32> {
    let mut cmd = Command::new(Tool::Biome.binary(root)?);
    cmd.current_dir(root)
        .env("BIOME_DISTRIBUTION", "npm")
        .arg("check");
    if let Ok(agent) = env::var("npm_config_user_agent")
        && let Some(name) = agent.split_whitespace().next()
    {
        cmd.env("NODE_PACKAGE_MANAGER", name);
    }
    if write {
        cmd.arg("--write");
    }
    build_process::run(cmd.args(BIOME_PATHS).args(args))
}
fn native(root: &Path, args: &[&str]) -> Result<i32> {
    build_process::run(
        Command::new(env::current_exe()?)
            .current_dir(root)
            .args(args)
            .arg("--source-checkout")
            .arg(root),
    )
}
fn preview(root: &Path) -> Result<i32> {
    let mut cmd = Command::new("xcrun");
    cmd.current_dir(root).arg("swiftc");
    #[derive(Deserialize)]
    struct Preview {
        targets: std::collections::BTreeMap<String, String>,
        arguments: Vec<String>,
    }
    let spec: Preview = serde_json::from_slice(&fs::read(
        root.join("contracts/verification/setup-preview.json"),
    )?)?;
    let target = spec
        .targets
        .get(architecture()?)
        .context("missing Swift preview target")?;
    cmd.args([
        "-typecheck",
        "-whole-module-optimization",
        "-target",
        target,
    ])
    .args(spec.arguments);
    let output = build_process::capture(&mut cmd, None)?;
    if output.code != 0 || output.exceeded {
        let bytes = if output.stderr.is_empty() {
            output.stdout
        } else {
            output.stderr
        };
        let message: Vec<_> = String::from_utf8_lossy(&bytes)
            .encode_utf16()
            .take(4000)
            .collect();
        eprintln!(
            "The setup UI preview does not compile: add the missing file or a stub to e2e/SetupPreview.swift.\n{}",
            String::from_utf16_lossy(&message)
        );
        return Ok(1);
    }
    println!("setup UI preview typechecks");
    Ok(0)
}
fn sources(root: &Path, extra: &[String]) -> Result<i32> {
    let mut code = native(root, &["contract", "--check"])?;
    if code == 0 {
        code = types(root, false)?;
    }
    if code == 0 {
        code = native(root, &["architecture", "--check"])?;
    }
    if code == 0 {
        code = native(root, &["check-sources"])?;
    }
    if code == 0 {
        code = preview(root)?;
    }
    if code == 0 {
        code = biome(root, false, extra)?;
    }
    Ok(code)
}
pub(super) fn run(root: &Path, command: &str, args: &[String]) -> Result<i32> {
    build_process::install_signals()?;
    match command {
        "check-source" => sources(root, args),
        "check-eval" if args.is_empty() => types(root, true),
        "check" => {
            let code = sources(root, &[])?;
            if code != 0 {
                return Ok(code);
            }
            let mut cat = vec!["check-catalog"];
            cat.extend(args.iter().map(String::as_str));
            native(root, &cat)
        }
        "format" => biome(root, true, args),
        "setup-preview" => match args {
            [check] if check == "--check" => preview(root),
            _ => bail!("usage: mcu-dev setup-preview --check"),
        },
        _ => bail!("unexpected {command} arguments"),
    }
}
