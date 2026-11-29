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
const REMOVED: &str = "Contents/Resources/mcp/skills/macos-computer-use/SKILL.md";
use crate::inventory::MANIFEST;
use crate::macho::{ad_hoc, cdhash, identity, verify_signature};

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
    expected_diff: &str,
    signer: &Value,
    archive: Option<&Value>,
) -> Vec<String> {
    if !previous.exists() || !incomplete.exists() {
        return vec!["absent".into()];
    }
    let mut out = Vec::new();
    let check = (|| -> Result<()> {
        ensure!(
            fs::symlink_metadata(previous)?.is_dir() && fs::symlink_metadata(incomplete)?.is_dir(),
            "predecessor app roots must be physical directories"
        );
        let pm = manifest(previous)?;
        if pm["source"]["commit"] != commit {
            out.push(format!("built from {}", pm["source"]["commit"]));
        }
        if pm["source"]["dirty"] != guard || pm["source"]["diff"] != expected_diff {
            out.push("built from a modified checkout".into());
        }
        if let Some(proof) = archive
            && (proof["manifestSha256"] != sha256(&fs::read(previous.join(MANIFEST))?)
                || proof["cdhash"] != cdhash(previous)?)
        {
            out.push("previous package differs from the pinned archive".into());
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

fn build_previous(root: &Path, commit: &str, guard: bool, previous: &Path) -> Result<()> {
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
            "Predecessor {commit} has no native packager; set MCU_PREDECESSOR_ARCHIVE_RECEIPT to its original signed build receipt and MCU_PREDECESSOR_ARCHIVE_APP to the archived app"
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
    Ok(())
}
fn copy_app(source: &Path, destination: &Path) -> Result<()> {
    let code = build_process::run(Command::new("/usr/bin/ditto").arg(source).arg(destination))?;
    ensure!(code == 0, "copy app: ditto exited {code}");
    Ok(())
}
fn make_incomplete(previous: &Path, incomplete: &Path) -> Result<()> {
    copy_app(previous, incomplete)?;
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
    if ad_hoc(&app)? {
        return clear("adhoc-candidate");
    }
    let expected = identity(&app)?;
    if expected["worker"]
        .as_str()
        .is_some_and(|s| s.contains("cdhash"))
    {
        return clear("adhoc-candidate");
    }
    let archive = crate::predecessor_archive::selected(commit, &expected)?;
    let (guard, expected_diff) = if archive.is_some() {
        (false, sha256(b""))
    } else {
        crate::predecessor_source::guard_patch(root, commit)?
    };
    let proof = archive.as_ref().map(|a| &a.proof);
    let reasons = stale(
        &previous,
        &incomplete,
        commit,
        guard,
        &expected_diff,
        &expected,
        proof,
    );
    if !reasons.is_empty() {
        let stage = tempfile::Builder::new()
            .prefix(".upgrade-")
            .tempdir_in(root.join("dist"))?;
        let prev = stage.path().join("previous.app");
        let inc = stage.path().join("incomplete.app");
        if let Some(a) = &archive {
            copy_app(&a.app, &prev)?;
        } else {
            build_previous(root, commit, guard, &prev)?;
        }
        if manifest(&prev)?["buildId"] == candidate["buildId"] {
            return clear("same-build-id");
        }
        make_incomplete(&prev, &inc)?;
        let problems = stale(&prev, &inc, commit, guard, &expected_diff, &expected, proof);
        ensure!(
            problems.is_empty(),
            "Upgrade inputs are not usable: {problems:?}"
        );
        ensure!(
            build_process::cancellation().is_none(),
            "predecessor preparation cancelled"
        );
        remove(&previous)?;
        remove(&incomplete)?;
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
    if let Some(archive) = archive {
        v["archive"] = archive.proof;
    }
    for (k,value) in json!({"prepared":true,"guardCopied":guard,"reused":reasons.is_empty(),"stale":reasons,"buildMs":started.elapsed().as_millis() as u64,"candidateBuildId":candidate["buildId"],
        "previous":{"path":PREVIOUS,"buildId":prior["buildId"],"cdhash":cdhash(&previous)?,"manifestSha256":sha256(&fs::read(previous.join(MANIFEST))?),"designatedRequirement":identity(&previous)?},
        "incomplete":{"path":INCOMPLETE,"removed":REMOVED,"cdhash":cdhash(&incomplete)?,"packageProblems":[format!("missing skill {REMOVED}")]}}).as_object().unwrap(){v[k]=value.clone();}
    Ok(v)
}
