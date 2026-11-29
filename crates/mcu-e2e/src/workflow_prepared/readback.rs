//! Independent controls: compiler effects, the sealed receipt and each session, read from
//! disk with system tools instead of the coordinator's own hasher or report.
use super::{APP, Lane, PRODUCT, RECORDS, STEPS, Suite, TSCONFIG, macho, read_json};
use anyhow::{Context, Result, ensure};
use serde_json::{Value, json};
use std::{
    fs,
    io::Write,
    os::unix::fs::MetadataExt,
    path::Path,
    process::{Command, Stdio},
};

pub(super) fn umask() -> u32 {
    // The runner has no other thread while it reads the process mask.
    unsafe {
        let mask = libc::umask(0);
        libc::umask(mask);
        u32::from(mask)
    }
}
/// Hash with the system tool so readbacks stay independent of the coordinator's hasher.
fn sha256(bytes: &[u8]) -> Result<String> {
    let mut child = Command::new("/usr/bin/openssl")
        .args(["dgst", "-sha256", "-r"])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()?;
    child
        .stdin
        .take()
        .context("openssl has no input")?
        .write_all(bytes)?;
    let out = child.wait_with_output()?;
    let line = String::from_utf8(out.stdout)?;
    let sum = line.split_whitespace().next().unwrap_or_default();
    ensure!(
        out.status.success() && sum.len() == 64 && sum.bytes().all(|b| b.is_ascii_hexdigit()),
        "openssl produced no SHA-256 digest"
    );
    Ok(sum.to_owned())
}
/// The receipt digest covers compact JSON. The published record is the same value, indented.
fn compact(pretty: &[u8]) -> Vec<u8> {
    let (mut string, mut escaped) = (false, false);
    pretty
        .iter()
        .copied()
        .filter(|&byte| {
            if !string {
                string = byte == b'"';
                return !byte.is_ascii_whitespace();
            }
            if escaped {
                escaped = false;
            } else if byte == b'\\' {
                escaped = true;
            } else if byte == b'"' {
                string = false;
            }
            true
        })
        .collect()
}

impl Suite {
    pub(super) fn records(&mut self, session: &Path) -> Result<()> {
        for name in RECORDS {
            let mode = fs::symlink_metadata(session.join(name))?.mode();
            ensure!(
                mode == 0o100_666 & !umask(),
                "{name} was published with mode {mode:o}"
            );
        }
        self.pass("session:record-modes");
        Ok(())
    }
    pub(super) fn reused(&mut self, args: &[&str], prepared: &Value, receipt: &Path) -> Result<()> {
        let (session, result) = self.session(args, None)?;
        ensure!(
            result["outcome"] == "passed"
                && result["steps"] == json!([])
                && result["provenance"] == prepared["provenance"]
                && result["preparation"].as_str().is_some_and(
                    |p| Path::new(p).canonicalize().ok() == receipt.canonicalize().ok()
                ),
            "reuse did not return the prepared build without steps: {result}"
        );
        ensure!(
            !session.join("prepared.json").try_exists()?,
            "reuse published a second receipt"
        );
        self.pass("reuse:no-steps-same-provenance");
        self.records(&session)?;
        self.unchanged(receipt)
    }
    pub(super) fn refused(&mut self, args: &[&str], reason: &str, receipt: &Path) -> Result<()> {
        let (session, result) = self.session(args, Some(reason))?;
        ensure!(
            result["outcome"] == "failed"
                && result["steps"] == json!([])
                && result["preparation"].is_null()
                && result["failure"]
                    .as_str()
                    .is_some_and(|f| f.contains(reason)),
            "refused session did not fail closed: {result}"
        );
        for name in RECORDS.into_iter().chain(["prepared.json"]) {
            ensure!(
                !session.join(name).try_exists()?,
                "a refusal published {name}"
            );
        }
        self.pass("refusal:no-steps-nothing-published");
        self.unchanged(receipt)
    }
    pub(super) fn unchanged(&mut self, receipt: &Path) -> Result<()> {
        ensure!(
            fs::read(receipt)? == self.receipt
                && fs::symlink_metadata(receipt)?.mode() == 0o100_600,
            "the prepared receipt changed"
        );
        self.pass("receipt:unchanged");
        Ok(())
    }

    /// The coordinator's passed build and eval steps must rest on working compilers.
    pub(super) fn compilers(&mut self) -> Result<()> {
        let product = self.root.join(APP).join("fixture");
        let run = self.spawn(&mut Command::new(&product))?;
        ensure!(
            macho(&product)? && run.exit == 0 && run.stdout == "prepared fixture\n",
            "the Swift build left no working product: {}",
            run.output
        );
        self.pass("compiler:swift-product-runs");
        let tsc = self.root.join("node_modules/.bin/tsc");
        let binary = tsc.canonicalize()?;
        ensure!(
            macho(&binary)? && binary.starts_with(self.root.join("node_modules")),
            "eval-check did not use a compiled compiler inside the dependency tree"
        );
        let accepted = self.spawn(Command::new(&tsc).args(["-p", "eval", "--noEmit"]))?;
        ensure!(
            accepted.exit == 0,
            "the TypeScript compiler rejected the fixture project: {}",
            accepted.output
        );
        // The ill-typed control lives outside the checkout so the source digest is untouched.
        let control = tempfile::Builder::new()
            .prefix("mcu-prepared-control-")
            .tempdir()?;
        fs::write(
            control.path().join("probe.ts"),
            "const ready: boolean = 1;\n",
        )?;
        fs::write(control.path().join("tsconfig.json"), TSCONFIG)?;
        let rejected = self.spawn(
            Command::new(&tsc)
                .arg("-p")
                .arg(control.path())
                .arg("--noEmit"),
        )?;
        ensure!(
            rejected.exit != 0 && !rejected.timed_out && rejected.output.contains("TS2322"),
            "the TypeScript compiler accepted an ill-typed control: {}",
            rejected.output
        );
        self.pass("compiler:typescript-accepts-and-rejects");
        Ok(())
    }

    /// Read the sealed receipt back against the session, its logs and the files on disk.
    pub(super) fn sealed(&mut self, session: &Path, result: &Value, receipt: &Path) -> Result<()> {
        let file = fs::symlink_metadata(receipt)?;
        ensure!(
            file.mode() == 0o100_600
                && file.len() <= 64 * 1024
                && receipt.parent() == Some(session),
            "the receipt is not a private regular file in its session"
        );
        self.pass("receipt:private-regular-file");
        let sealed = read_json(receipt)?;
        let digest = result
            .pointer("/source/digest")
            .and_then(Value::as_str)
            .unwrap_or_default();
        let version = if self.lane == Lane::Legacy { 2 } else { 3 };
        ensure!(
            sealed["version"] == version
                && sealed["checkout"]
                    .as_str()
                    .is_some_and(|c| Path::new(c) == self.root)
                && digest.len() == 64
                && sealed["sourceDigest"] == digest,
            "receipt identity differs from its session: {sealed}"
        );
        let checks = sealed["checks"]
            .as_array()
            .context("receipt has no checks")?;
        ensure!(
            checks.len() == STEPS.len(),
            "receipt has {} checks",
            checks.len()
        );
        for (check, name) in checks.iter().zip(STEPS) {
            let log = session.join(format!("{name}.log"));
            ensure!(
                check["name"] == name
                    && check["exit"] == 0
                    && check["log"].as_str().is_some_and(|l| Path::new(l) == log)
                    && check["sha256"] == sha256(&fs::read(&log)?)?,
                "receipt {name} evidence differs from its log"
            );
        }
        self.pass("receipt:ordered-checks-and-log-hashes");
        let published = fs::read(session.join("build-provenance.json"))?;
        let provenance: Value = serde_json::from_slice(&published)?;
        ensure!(
            sealed["buildDigest"] == sha256(&compact(&published))?
                && provenance == result["provenance"],
            "receipt build digest differs from the published provenance"
        );
        self.pass("receipt:build-digest");
        for path in [
            format!("{APP}/fixture"),
            format!("{APP}/Contents/Resources/rust-build-manifest.json"),
            PRODUCT.to_owned(),
        ] {
            let file = self.root.join(&path);
            let entry = provenance["workerFiles"]
                .as_array()
                .and_then(|files| files.iter().find(|f| f["path"] == path))
                .with_context(|| format!("provenance omits {path}"))?;
            ensure!(
                entry["sha256"] == sha256(&fs::read(&file)?)?
                    && entry["mode"] == fs::symlink_metadata(&file)?.mode(),
                "provenance differs from {path} on disk"
            );
        }
        self.pass("receipt:products-match-disk");
        if self.lane == Lane::Native {
            self.native_identity(&sealed, &provenance)?;
        }
        self.records(session)
    }

    /// A version 3 receipt names no JavaScript runtime, binds each compiler to the file that
    /// runs and records the commands the standard package entries stand for.
    fn native_identity(&mut self, sealed: &Value, provenance: &Value) -> Result<()> {
        let tools = &sealed["tools"];
        ensure!(
            tools["toolchain"] == "native"
                && sealed.get("toolsDigest").is_none()
                && tools.get("bun").is_none()
                && tools.get("node").is_none()
                && provenance["toolchain"] == "native"
                && provenance.get("bun").is_none(),
            "the native receipt or its provenance names a JavaScript runtime: {sealed}"
        );
        let compilers = tools["compilers"].as_array().context("no compilers")?;
        ensure!(
            compilers
                .iter()
                .map(|c| &c["name"])
                .eq(["typescript", "biome"]),
            "unexpected compilers: {compilers:?}"
        );
        for compiler in compilers {
            let path = Path::new(compiler["path"].as_str().context("compiler path")?);
            ensure!(
                path.starts_with(self.root.join("node_modules"))
                    && macho(path)?
                    && compiler["sha256"] == sha256(&fs::read(path)?)?,
                "the receipt does not bind {} to the file that runs",
                path.display()
            );
        }
        self.pass("receipt:compilers-bound-to-files");
        let fmt = json!(["./scripts/mcu-cargo", "fmt", "--all", "--", "--check"]);
        let clippy = json!([
            "./scripts/mcu-cargo",
            "clippy",
            "--workspace",
            "--all-targets",
            "--locked",
            "--",
            "-D",
            "warnings"
        ]);
        let commands = [
            json!([["./scripts/mcu-dev", "check-source"]]),
            json!([fmt, clippy]),
            json!([["mcu-dev", "check-eval"]]),
            json!([["./scripts/mcu-dev", "build"]]),
            json!([["./scripts/mcu-dev", "check-catalog"]]),
        ];
        let checks = sealed["checks"]
            .as_array()
            .context("receipt has no checks")?;
        ensure!(
            checks.iter().map(|check| &check["command"]).eq(&commands),
            "the receipt records other commands than the standard ones: {checks:?}"
        );
        self.pass("receipt:standard-commands");
        Ok(())
    }
}
