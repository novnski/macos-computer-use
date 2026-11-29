//! Guarded release builds for the shipped binaries and the native guest fixtures.
use std::{path::Path, process::Command};

use anyhow::{Context, Result, ensure};

pub(super) const MAIN: &str = "Contents/MacOS/macos-computer-use-worker";

pub(super) struct Product {
    pub package: &'static str,
    pub binary: &'static str,
    pub path: &'static str,
    pub role: &'static str,
}

// Declaration order is also the order of products in the signed build receipt.
pub(super) const PRODUCTS: &[Product] = &[
    Product {
        package: "mcu-cli",
        binary: "mcu",
        path: "Contents/MacOS/mcu",
        role: "cli",
    },
    Product {
        package: "mcu-app",
        binary: "mcu-app",
        path: MAIN,
        role: "main-executable",
    },
    Product {
        package: "mcu-server",
        binary: "mcu-server",
        path: "Contents/MacOS/mcu-server",
        role: "server",
    },
    Product {
        package: "mcu-gateway",
        binary: "mcu-gateway",
        path: "Contents/MacOS/mcu-gateway",
        role: "gateway",
    },
    Product {
        package: "mcu-substitution-guard",
        binary: "mcu-substitution-guard",
        path: "Contents/MacOS/mcu-substitution-guard",
        role: "substitution-guard",
    },
    Product {
        package: "mcu-scripts",
        binary: "mcu-scripts",
        path: "Contents/Helpers/macOS Computer Use Scripts.app/Contents/MacOS/macos-computer-use-scripts",
        role: "scripts-helper",
    },
];

#[derive(serde::Serialize)]
pub(super) struct Fixture {
    package: &'static str,
    pub example: &'static str,
    pub destination: &'static str,
}

const FIXTURES: &[Fixture] = &[
    Fixture {
        package: "mcu-telemetry",
        example: "telemetry-probe",
        destination: "build/rust-telemetry-probe",
    },
    Fixture {
        package: "mcu-engine",
        example: "rm044_transport_fixture",
        destination: "dist/rm044-transport-fixture",
    },
    Fixture {
        package: "mcu-substitution-guard",
        example: "owner_protocol_fixture",
        destination: "dist/mcu-owner-protocol-fixture",
    },
];

pub(super) fn guarded_cargo(root: &Path) -> Result<Command> {
    let launcher = root.join("scripts/mcu-cargo");
    let mut cmd = if launcher.is_file() {
        Command::new(launcher)
    } else {
        let mut c = Command::new(std::env::current_exe()?);
        c.args(["cargo", "--source-checkout"]).arg(root).arg("--");
        c
    };
    cmd.current_dir(root);
    Ok(cmd)
}

fn release_command(root: &Path, target: Option<&str>) -> Result<Command> {
    let mut cargo = guarded_cargo(root)?;
    cargo
        .args(["build", "--release", "--locked"])
        .env("MACOSX_DEPLOYMENT_TARGET", "14.2")
        .stdout(std::io::stderr());
    if let Some(target) = target {
        cargo.args(["--target", target]);
    }
    // Selecting the same product packages preserves Cargo's unified dependency features.
    // The --bin and --example selectors below determine which executables are linked.
    for product in PRODUCTS {
        cargo.args(["-p", product.package]);
    }
    Ok(cargo)
}

pub(super) fn build_products(root: &Path, target: Option<&str>) -> Result<()> {
    let mut cargo = release_command(root, target)?;
    for product in PRODUCTS {
        cargo.args(["--bin", product.binary]);
    }
    let status = cargo.status().context("Running guarded Cargo build")?;
    ensure!(status.success(), "Guarded Cargo build exited with {status}");
    Ok(())
}

pub(super) fn build_fixtures(root: &Path, target: Option<&str>) -> Result<&'static [Fixture]> {
    let mut cargo = release_command(root, target)?;
    for fixture in FIXTURES {
        cargo.args(["-p", fixture.package, "--example", fixture.example]);
    }
    let status = cargo.status().context("Building guest fixture examples")?;
    if !status.success() {
        use std::os::unix::process::ExitStatusExt;
        std::process::exit(
            status
                .code()
                .unwrap_or_else(|| 128 + status.signal().unwrap_or(0)),
        );
    }
    Ok(FIXTURES)
}
