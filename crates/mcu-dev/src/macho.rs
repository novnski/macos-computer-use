use std::env;
use std::fs;
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::process::Command;

use anyhow::{Context, Result, bail, ensure};
use serde_json::{Value, json};

use crate::build_targets::{Fixture, PRODUCTS, build_products};
use crate::provenance::sha256;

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

fn sign_info(app: &Path, args: &[&str]) -> Result<String> {
    let out = Command::new("/usr/bin/timeout")
        .args(["-k", "2", "30", "/usr/bin/codesign"])
        .args(args)
        .arg(app)
        .output()?;
    ensure!(
        out.status.success(),
        "codesign {}: {}",
        app.display(),
        String::from_utf8_lossy(&out.stderr).trim()
    );
    Ok(format!(
        "{}{}",
        String::from_utf8_lossy(&out.stdout),
        String::from_utf8_lossy(&out.stderr)
    ))
}

pub(super) fn verify_signature(app: &Path) -> Result<()> {
    sign_info(app, &["--verify", "--deep", "--strict"]).map(|_| ())
}

pub(super) fn identity(app: &Path) -> Result<Value> {
    let requirement = |p: &Path| -> Result<String> {
        sign_info(p, &["-d", "-r-"])?
            .lines()
            .find(|x| x.starts_with("designated =>"))
            .map(str::to_owned)
            .context("missing designated requirement")
    };
    Ok(
        json!({"worker":requirement(app)?,"helper":requirement(&app.join("Contents/Helpers/macOS Computer Use Scripts.app"))?}),
    )
}
pub(super) fn cdhash(app: &Path) -> Result<String> {
    sign_info(app, &["-dvvv"])?
        .lines()
        .find_map(|x| x.strip_prefix("CDHash="))
        .filter(|s| !s.is_empty() && s.bytes().all(|b| b.is_ascii_hexdigit()))
        .map(str::to_owned)
        .context("missing CDHash")
}
pub(super) fn ad_hoc(app: &Path) -> Result<bool> {
    Ok(sign_info(app, &["-dv", "--verbose=3"])?
        .lines()
        .any(|l| l == "Signature=adhoc"))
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

    pub fn sign_fixture(&self, path: &Path, identifier: &str) -> Result<()> {
        output(
            Command::new("/usr/bin/codesign")
                .args([
                    "--force",
                    "--sign",
                    &self.identity,
                    "--timestamp=none",
                    "--identifier",
                    identifier,
                ])
                .arg(path),
        )?;
        Ok(())
    }

    pub(super) fn sign_incomplete_fixture(self, path: &Path) -> Result<()> {
        let code = crate::build_process::run(
            Command::new("/usr/bin/timeout")
                .args([
                    "-k",
                    "3",
                    "60",
                    "/usr/bin/codesign",
                    "--force",
                    "--options",
                    "runtime",
                    "--timestamp=none",
                    "--identifier",
                    "dev.novnski.macos-computer-use.worker",
                    "--sign",
                    &self.identity,
                ])
                .arg(path),
        )?;
        ensure!(
            code == 0,
            "signing the incomplete predecessor exited {code}"
        );
        Ok(())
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

fn strip_local_symbols(path: &Path) -> Result<()> {
    output(Command::new("/usr/bin/strip").arg("-x").arg(path))?;
    Ok(())
}

pub(super) fn stage_fixtures(
    root: &Path,
    target: Option<&str>,
    fixtures: &[Fixture],
) -> Result<()> {
    let cpu = target
        .and_then(|triple| triple.split_once('-'))
        .map_or(env::consts::ARCH, |(cpu, _)| cpu);
    let arch = if cpu == "aarch64" { "arm64" } else { cpu };
    let examples = root
        .join("target")
        .join(target.unwrap_or(""))
        .join("release/examples");
    let mut products = Vec::with_capacity(fixtures.len());
    let mut staged = Vec::with_capacity(fixtures.len());
    for fixture in fixtures {
        let destination = root.join(fixture.destination);
        let parent = destination
            .parent()
            .context("missing fixture destination directory")?;
        fs::create_dir_all(parent)?;
        // Apple strip derives the ad-hoc signature identifier from this basename.
        // Keep it stable while staging privately on the destination filesystem.
        let staging = tempfile::tempdir_in(parent)?;
        let binary = staging.path().join(
            destination
                .file_name()
                .context("missing fixture filename")?,
        );
        fs::copy(examples.join(fixture.example), &binary)
            .with_context(|| format!("staging fixture {}", fixture.example))?;
        output(
            Command::new("/usr/bin/lipo")
                .arg(&binary)
                .args(["-verify_arch", arch]),
        )?;
        strip_local_symbols(&binary)?;
        fs::set_permissions(&binary, fs::Permissions::from_mode(0o755))?;
        let bytes = fs::read(&binary)?;
        staged.push((staging, binary, destination));
        products.push(json!({
            "path": fixture.destination, "sha256": sha256(&bytes), "bytes": bytes.len(),
            "source": format!("guarded-rust-build:examples/{}", fixture.example)
        }));
    }
    for (_staging, binary, destination) in staged {
        fs::rename(binary, destination)?;
    }
    println!("{}", serde_json::to_string(&products)?);
    Ok(())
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
            build_products(root, target)?;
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
        strip_local_symbols(&path)?;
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
