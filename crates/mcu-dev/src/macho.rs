use std::env;
use std::fs;
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::process::Command;

use anyhow::{Context, Result, bail, ensure};
use serde_json::{Value, json};

pub(super) const MAIN: &str = "Contents/MacOS/macos-computer-use-worker";

pub(super) struct Product {
    pub package: &'static str,
    binary: &'static str,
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

fn output(command: &mut Command) -> Result<String> {
    let result = command
        .output()
        .with_context(|| format!("Running {command:?}"))?;
    ensure!(
        result.status.success(),
        "{command:?} exited with {}: {}",
        result.status,
        String::from_utf8_lossy(&result.stderr).trim()
    );
    String::from_utf8(result.stdout).context("Reading tool output")
}

/// Installed-worker suites require the certificate identity already used by the guest gate.
pub fn check_installed_worker(app: &Path) -> Result<()> {
    output(
        Command::new("/usr/bin/codesign")
            .args(["--verify", "--deep", "--strict"])
            .arg(app),
    )?;
    let info = Command::new("/usr/bin/codesign")
        .args(["-d", "--verbose=2", "-r-"])
        .arg(app)
        .output()?;
    ensure!(
        info.status.success(),
        "cannot inspect installed-worker signing identity"
    );
    let lines = format!(
        "{}\n{}",
        String::from_utf8_lossy(&info.stdout),
        String::from_utf8_lossy(&info.stderr)
    );
    let requirement = lines.lines().find(|line| {
        line.starts_with("designated => ") || line.starts_with("# designated => cdhash ")
    });
    ensure!(
        !lines.lines().any(|line| line.trim() == "Signature=adhoc")
            && !requirement.is_some_and(|line| line.contains("cdhash")),
        "This worker is ad-hoc signed. Installed-worker verification requires a certificate-signed build for its existing guest permissions. Use the focused native-distribution suite to verify this private bundle."
    );
    ensure!(
        requirement.is_some(),
        "No certificate-backed designated requirement found for installed-worker verification"
    );
    Ok(())
}

pub struct Signer {
    identity: String,
    timestamp: bool,
}

impl Signer {
    pub fn discover() -> Result<Self> {
        let identity = match env::var("MACOS_COMPUTER_USE_SIGNING_IDENTITY") {
            Ok(identity) => identity,
            Err(env::VarError::NotPresent) => {
                let listing = output(Command::new("/usr/bin/security").args([
                    "find-identity",
                    "-v",
                    "-p",
                    "codesigning",
                ]))?;
                let mut suitable = listing.lines().filter_map(|line| {
                    let (prefix, label) = line.split_once('"')?;
                    let hash = prefix.split_whitespace().last()?;
                    (hash.len() == 40
                        && hash.bytes().all(|b| b.is_ascii_hexdigit())
                        && (label.starts_with("Apple Development:")
                            || label.starts_with("Developer ID Application:")))
                    .then_some(hash)
                });
                match (suitable.next(), suitable.next()) {
                    (Some(hash), None) => hash.to_owned(),
                    _ => bail!(
                        "Select MACOS_COMPUTER_USE_SIGNING_IDENTITY; ad-hoc requires explicit '-'"
                    ),
                }
            }
            Err(error) => return Err(error.into()),
        };
        ensure!(
            !identity.is_empty(),
            "MACOS_COMPUTER_USE_SIGNING_IDENTITY is empty"
        );
        Ok(Self {
            identity,
            timestamp: env::var_os("MACOS_COMPUTER_USE_RELEASE_TIMESTAMP").as_deref()
                == Some(std::ffi::OsStr::new("1")),
        })
    }

    pub fn sign(&self, path: &Path, id: Option<&str>, entitlements: Option<&Path>) -> Result<()> {
        let mut command = Command::new("/usr/bin/codesign");
        command.args([
            "--force",
            "--options",
            "runtime",
            if self.timestamp {
                "--timestamp"
            } else {
                "--timestamp=none"
            },
        ]);
        if let Some(id) = id {
            command.args(["--identifier", id]);
        }
        if let Some(entitlements) = entitlements {
            command.arg("--entitlements").arg(entitlements);
        }
        command.args(["--sign", &self.identity]).arg(path);
        output(&mut command)?;
        Ok(())
    }
}

fn build_slice(root: &Path, target: Option<&str>) -> Result<()> {
    let mut cargo = Command::new("python3");
    cargo
        .current_dir(root)
        .arg("scripts/cargo.py")
        .args(["build", "--release", "--locked"])
        .env("MACOSX_DEPLOYMENT_TARGET", "14.2");
    if let Some(target) = target {
        cargo.args(["--target", target]);
    }
    for product in PRODUCTS {
        cargo.args(["-p", product.package, "--bin", product.binary]);
    }
    // Stream the build log to stderr; stdout belongs to the packager's receipt.
    let status = cargo
        .stdout(std::io::stderr())
        .status()
        .context("Running guarded Cargo build")?;
    ensure!(status.success(), "Guarded Cargo build exited with {status}");
    Ok(())
}

fn dependencies(path: &Path) -> Result<Vec<String>> {
    let listing = output(
        Command::new("/usr/bin/otool")
            .args(["-arch", "all", "-L"])
            .arg(path),
    )?;
    let mut dependencies = Vec::new();
    for line in listing
        .lines()
        .filter(|line| line.starts_with(char::is_whitespace))
    {
        let entry = line.trim();
        let lower = entry.to_ascii_lowercase();
        ensure!(
            (entry.starts_with("/usr/lib/") || entry.starts_with("/System/Library/"))
                && ![
                    "libswift",
                    "node",
                    "bun",
                    "javascriptcore",
                    "quickjs",
                    "libv8"
                ]
                .iter()
                .any(|word| lower.contains(word)),
            "External runtime in {}: {entry}",
            path.display()
        );
        if !dependencies.iter().any(|prior| prior == entry) {
            dependencies.push(entry.to_owned());
        }
    }
    ensure!(
        !dependencies.is_empty(),
        "No Mach-O dependencies found in {}",
        path.display()
    );
    Ok(dependencies)
}

pub fn stage_products(
    root: &Path,
    app: &Path,
    staging: &Path,
    universal: bool,
    skip: bool,
) -> Result<Vec<Value>> {
    let targets: &[Option<&str>] = if universal {
        &[Some("aarch64-apple-darwin"), Some("x86_64-apple-darwin")]
    } else {
        &[None]
    };
    let mut slices = Vec::<PathBuf>::new();
    for &target in targets {
        if !skip {
            build_slice(root, target)?;
        }
        let release = root
            .join("target")
            .join(target.unwrap_or(""))
            .join("release");
        let slice = staging.join(target.unwrap_or("native"));
        fs::create_dir_all(&slice)?;
        for product in PRODUCTS {
            let binary = product.binary;
            fs::copy(release.join(binary), slice.join(binary))
                .with_context(|| format!("Staging {binary} from {}", release.display()))?;
        }
        slices.push(slice);
    }
    let mut products = Vec::new();
    for product in PRODUCTS {
        let binary = product.binary;
        let relative = product.path;
        let path = app.join(relative);
        fs::create_dir_all(path.parent().context("Missing product directory")?)?;
        if universal {
            let mut lipo = Command::new("/usr/bin/xcrun");
            lipo.args(["lipo", "-create"])
                .args(slices.iter().map(|slice| slice.join(binary)))
                .arg("-output")
                .arg(&path);
            output(&mut lipo)?;
        } else {
            fs::rename(slices[0].join(binary), &path)?;
        }
        // Keep the release targets unstripped for profiling and symbolication.
        output(Command::new("/usr/bin/strip").arg("-x").arg(&path))?;
        fs::set_permissions(&path, fs::Permissions::from_mode(0o755))?;
        if universal {
            output(Command::new("/usr/bin/xcrun").arg("lipo").arg(&path).args([
                "-verify_arch",
                "arm64",
                "x86_64",
            ]))?;
        }
        products.push(json!({
            "path": relative,
            "bytes": fs::metadata(&path)?.len(),
            "dependencies": dependencies(&path)?,
        }));
    }
    Ok(products)
}
