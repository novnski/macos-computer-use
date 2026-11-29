//! Prepare and verify the two developer-only inputs used by upgrade and rollback checks.
use crate::{
    build_process, inventory,
    macho::Signer,
    package::APP_NAME,
    provenance::{comparison_commit, sha256},
};
use anyhow::{Context, Result, bail, ensure};
use serde_json::{Value, json};
use std::{
    fs,
    fs::File,
    io,
    path::Path,
    process::{Command, Output},
    time::Instant,
};

const PREVIOUS: &str = "dist/rust-previous.app";
const INCOMPLETE: &str = "dist/rust-signed-incomplete.app";
const HELPER: &str = "Contents/Helpers/macOS Computer Use Scripts.app";
const REMOVED: &str = "Contents/Resources/mcp/skills/macos-computer-use/SKILL.md";
pub(super) const MANIFEST: &str = "Contents/Resources/rust-build-manifest.json";

fn text(output: Output) -> Result<String> {
    ensure!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr).trim()
    );
    Ok(String::from_utf8(output.stdout)?.trim().to_owned())
}
fn git(root: &Path, args: &[&str]) -> Result<String> {
    text(Command::new("git").current_dir(root).args(args).output()?)
}

pub(super) fn select(root: &Path, reference: Option<&str>) -> Result<Value> {
    let selection = |commit: String, method: &str, r: &str| json!({"commit":commit,"selectedBy":method,"ref":r});
    if let Some(r) = reference {
        ensure!(!r.is_empty(), "empty predecessor ref");
        let commit =
            comparison_commit(root, r).with_context(|| format!("Unknown predecessor ref {r}"))?;
        return Ok(selection(commit, "argument", r));
    }
    let head = comparison_commit(root, "HEAD")?;
    let release = regex::Regex::new(r"^v?[0-9]+(?:\.[0-9]+)+")?;
    for tag in git(root, &["tag", "--merged", "HEAD", "--sort=-creatordate"])?
        .lines()
        .filter(|t| release.is_match(t))
    {
        let commit = comparison_commit(root, tag)?;
        if commit != head {
            return Ok(selection(commit, "tag", tag));
        }
    }
    let main = ["origin/main", "main"]
        .into_iter()
        .find(|r| comparison_commit(root, r).is_ok())
        .context("No main branch to upgrade from; fetch origin")?;
    let base = Command::new("git")
        .current_dir(root)
        .args(["merge-base", "HEAD", main])
        .output()?;
    if base.status.success() {
        let base = text(base)?;
        if base != head {
            return Ok(selection(base, "merge-base", main));
        }
    } else {
        ensure!(
            base.status.code() == Some(1),
            "git merge-base: {}",
            String::from_utf8_lossy(&base.stderr)
        );
    }
    Ok(selection(
        comparison_commit(root, "HEAD^1").context("HEAD has no parent to upgrade from")?,
        "first-parent",
        "HEAD^1",
    ))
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

fn identity(app: &Path) -> Result<Value> {
    let requirement = |p: &Path| -> Result<String> {
        sign_info(p, &["-d", "-r-"])?
            .lines()
            .find(|x| x.starts_with("designated =>"))
            .map(str::to_owned)
            .context("missing designated requirement")
    };
    Ok(json!({"worker":requirement(app)?,"helper":requirement(&app.join(HELPER))?}))
}
fn cdhash(app: &Path) -> Result<String> {
    sign_info(app, &["-dvvv"])?
        .lines()
        .find_map(|x| x.strip_prefix("CDHash="))
        .filter(|s| !s.is_empty() && s.bytes().all(|b| b.is_ascii_hexdigit()))
        .map(str::to_owned)
        .context("missing CDHash")
}
fn manifest(app: &Path) -> Result<Value> {
    let m: Value = serde_json::from_slice(&fs::read(app.join(MANIFEST))?)?;
    ensure!(
        m["runtime"] == "rust"
            && m["buildId"].as_str().is_some_and(|x| !x.is_empty())
            && m["products"].is_array(),
        "invalid Rust build manifest"
    );
    Ok(m)
}
fn guard_differs(root: &Path, commit: &str) -> Result<bool> {
    let old = Command::new("git")
        .current_dir(root)
        .args(["show", &format!("{commit}:scripts/cargo.py")])
        .output()?;
    Ok(!old.status.success() || old.stdout != fs::read(root.join("scripts/cargo.py"))?)
}

pub(super) fn remove(path: &Path) -> Result<()> {
    match fs::symlink_metadata(path) {
        Ok(m) if m.is_dir() => fs::remove_dir_all(path)?,
        Ok(_) => fs::remove_file(path)?,
        Err(e) if e.kind() == io::ErrorKind::NotFound => {}
        Err(e) => return Err(e.into()),
    }
    Ok(())
}

fn stale(
    previous: &Path,
    incomplete: &Path,
    commit: &str,
    guard: bool,
    signer: &Value,
) -> Vec<String> {
    if !previous.exists() || !incomplete.exists() {
        return vec!["absent".into()];
    }
    let mut out = Vec::new();
    let check = (|| -> Result<()> {
        let pm = manifest(previous)?;
        if pm["source"]["commit"] != commit {
            out.push(format!("built from {}", pm["source"]["commit"]));
        }
        if pm["source"]["dirty"] != guard {
            out.push("built from a modified checkout".into());
        }
        for (name, app) in [("previous", previous), ("incomplete", incomplete)] {
            if verify_signature(app).is_err() {
                out.push(format!("{name} signature is invalid"));
            } else if &identity(app)? != signer {
                out.push(format!("{name} has another designated requirement"));
            }
        }
        if !inventory::predecessor_problems(previous, &pm["resources"])?.is_empty() {
            out.push("previous package is incomplete".into());
        }
        if inventory::predecessor_problems(incomplete, &manifest(incomplete)?["resources"])?
            != [format!("missing skill {REMOVED}")]
        {
            out.push(format!("incomplete bundle must lack only {REMOVED}"));
        }
        if fs::read(previous.join(MANIFEST))? != fs::read(incomplete.join(MANIFEST))? {
            out.push("incomplete bundle comes from another build".into());
        }
        Ok(())
    })();
    if let Err(e) = check {
        out.push(format!("{e:#}"));
    }
    out
}

fn rebuild(
    root: &Path,
    commit: &str,
    guard: bool,
    previous: &Path,
    incomplete: &Path,
) -> Result<()> {
    let tmp = tempfile::Builder::new()
        .prefix("previous-source-")
        .tempdir_in(root.join("build"))?;
    let checkout = tmp.path().join("source");
    text(
        Command::new("git")
            .current_dir(root)
            .args(["worktree", "add", "--detach"])
            .arg(&checkout)
            .arg(commit)
            .output()?,
    )?;
    let run = (|| -> Result<()> {
        let builder = checkout.join("scripts/mcu-dev");
        ensure!(
            builder.is_file(),
            "Predecessor {commit} has no native packager; supply verified immutable historical inputs"
        );
        if guard {
            fs::copy(
                root.join("scripts/cargo.py"),
                checkout.join("scripts/cargo.py"),
            )?;
        }
        let log = File::create(root.join("build/rust-previous-build.log"))?;
        let code = build_process::run(
            Command::new(builder)
                .current_dir(&checkout)
                .args(["app", "--source-checkout"])
                .arg(&checkout)
                .arg("--out")
                .arg(previous)
                .stdout(log.try_clone()?)
                .stderr(log),
        )?;
        ensure!(
            code == 0,
            "Predecessor build of {commit} exited {code}; see build/rust-previous-build.log"
        );
        Ok(())
    })();
    let cleanup = text(
        Command::new("git")
            .current_dir(root)
            .args(["worktree", "remove", "--force"])
            .arg(&checkout)
            .output()?,
    );
    cleanup.context("removing owned predecessor worktree")?;
    run?;
    let code = build_process::run(Command::new("/usr/bin/ditto").arg(previous).arg(incomplete))?;
    ensure!(code == 0, "copy previous package: ditto exited {code}");
    fs::remove_file(incomplete.join(REMOVED))?;
    Signer::discover()?.sign_incomplete_fixture(incomplete)?;
    Ok(())
}

pub(super) fn prepare(root: &Path, selection: Value, candidate: &Value) -> Result<Value> {
    let started = Instant::now();
    let app = root.join("build").join(APP_NAME);
    let commit = selection["commit"]
        .as_str()
        .context("missing predecessor commit")?;
    let previous = root.join(PREVIOUS);
    let incomplete = root.join(INCOMPLETE);
    let clear = |reason: &str| -> Result<Value> {
        remove(&previous)?;
        remove(&incomplete)?;
        let mut v = selection.clone();
        v["prepared"] = json!(false);
        v["skipped"] = json!(reason);
        Ok(v)
    };
    if candidate["source"]["commit"] == commit && candidate["source"]["diff"] == sha256(b"") {
        return clear("candidate-is-predecessor");
    }
    if sign_info(&app, &["-dv", "--verbose=3"])?
        .lines()
        .any(|l| l == "Signature=adhoc")
    {
        return clear("adhoc-candidate");
    }
    let expected = identity(&app)?;
    if expected["worker"]
        .as_str()
        .is_some_and(|s| s.contains("cdhash"))
    {
        return clear("adhoc-candidate");
    }
    let guard = guard_differs(root, commit)?;
    let reasons = stale(&previous, &incomplete, commit, guard, &expected);
    if !reasons.is_empty() {
        remove(&previous)?;
        remove(&incomplete)?;
        let stage = tempfile::Builder::new()
            .prefix(".upgrade-")
            .tempdir_in(root.join("dist"))?;
        let prev = stage.path().join("previous.app");
        let inc = stage.path().join("incomplete.app");
        rebuild(root, commit, guard, &prev, &inc)?;
        if manifest(&prev)?["buildId"] == candidate["buildId"] {
            return clear("same-build-id");
        }
        let problems = stale(&prev, &inc, commit, guard, &expected);
        ensure!(
            problems.is_empty(),
            "Upgrade inputs are not usable: {problems:?}"
        );
        fs::rename(prev, &previous)?;
        if let Err(e) = fs::rename(inc, &incomplete) {
            remove(&previous)?;
            return Err(e.into());
        }
    }
    let prior = manifest(&previous)?;
    if prior["buildId"] == candidate["buildId"] {
        return clear("same-build-id");
    }
    if let Some(code) = build_process::cancellation() {
        bail!("predecessor preparation cancelled ({code})");
    }
    let mut v = selection;
    for (k,value) in json!({"prepared":true,"guardCopied":guard,"reused":reasons.is_empty(),"stale":reasons,"buildMs":started.elapsed().as_millis() as u64,"candidateBuildId":candidate["buildId"],
        "previous":{"path":PREVIOUS,"buildId":prior["buildId"],"cdhash":cdhash(&previous)?,"manifestSha256":sha256(&fs::read(previous.join(MANIFEST))?),"designatedRequirement":identity(&previous)?},
        "incomplete":{"path":INCOMPLETE,"removed":REMOVED,"cdhash":cdhash(&incomplete)?,"packageProblems":[format!("missing skill {REMOVED}")]}}).as_object().unwrap(){v[k]=value.clone();}
    Ok(v)
}
