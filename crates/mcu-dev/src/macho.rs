use std::env;
use std::fs;
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::process::Command;

use anyhow::{Context, Result, bail, ensure};
use serde_json::{Value, json};

// (Cargo package, binary target, path in the signed app)
const PRODUCTS: &[(&str, &str, &str)] = &[
    ("mcu-cli", "mcu", "Contents/MacOS/mcu"),
    (
        "mcu-app",
        "mcu-app",
        "Contents/MacOS/macos-computer-use-worker",
    ),
    ("mcu-server", "mcu-server", "Contents/MacOS/mcu-server"),
    ("mcu-gateway", "mcu-gateway", "Contents/MacOS/mcu-gateway"),
    (
        "mcu-substitution-guard",
        "mcu-substitution-guard",
        "Contents/MacOS/mcu-substitution-guard",
    ),
    (
        "mcu-scripts",
        "mcu-scripts",
        "Contents/Helpers/macOS Computer Use Scripts.app/Contents/MacOS/macos-computer-use-scripts",
    ),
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
    for &(package, binary, _) in PRODUCTS {
        cargo.args(["-p", package, "--bin", binary]);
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
        for &(_, binary, _) in PRODUCTS {
            fs::copy(release.join(binary), slice.join(binary))
                .with_context(|| format!("Staging {binary} from {}", release.display()))?;
        }
        slices.push(slice);
    }
    let mut products = Vec::new();
    for &(_, binary, relative) in PRODUCTS {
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
