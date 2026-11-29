//! Import an existing signed product as data when its historical builder required JavaScript.
use crate::{inventory, inventory::MANIFEST, macho, provenance::sha256};
use anyhow::{Context, Result, ensure};
use serde_json::{Value, json};
use std::{
    fs,
    path::{Path, PathBuf},
};

pub(super) struct Archive {
    pub app: PathBuf,
    pub proof: Value,
}

pub(super) fn verify(commit: &str, app: &Path, receipt: &Path) -> Result<Value> {
    macho::verify_signature(app)?;
    let signer = macho::identity(app)?;
    ensure!(
        !signer["worker"]
            .as_str()
            .unwrap_or_default()
            .contains("cdhash")
            && !macho::ad_hoc(app)?,
        "historical archive must be certificate-signed"
    );
    let raw = fs::read(receipt)?;
    let built: Value = serde_json::from_slice(&raw)?;
    let manifest = fs::read(app.join(MANIFEST))?;
    let m: Value = serde_json::from_slice(&manifest)?;
    ensure!(
        built["ok"] == true
            && m["runtime"] == "rust"
            && m["source"]["commit"] == commit
            && m["source"]["dirty"] == false
            && m["source"]["diff"] == sha256(b"")
            && built["source"] == m["source"]
            && built["buildId"] == m["buildId"]
            && m["buildId"].as_str().is_some_and(|s| !s.is_empty())
            && built["universal"] == m["universal"],
        "archive source/build identity differs from selected clean commit {commit}"
    );
    let problems = inventory::predecessor_problems(app, &m["resources"])?;
    ensure!(
        problems.is_empty(),
        "incomplete historical archive: {problems:?}"
    );
    let mut recorded = built["files"]
        .as_array()
        .context("archive build receipt lacks signed files")?
        .clone();
    let mut files = inventory::predecessor_files(app, &m["resources"])?;
    let sort =
        |rows: &mut Vec<Value>| rows.sort_by(|a, b| a["path"].as_str().cmp(&b["path"].as_str()));
    sort(&mut recorded);
    sort(&mut files);
    ensure!(
        recorded == files,
        "archived signed files differ from the original build receipt"
    );
    Ok(
        json!({"commit":commit,"buildId":m["buildId"],"buildReceiptSha256":sha256(&raw),"manifestSha256":sha256(&manifest),
             "cdhash":macho::cdhash(app)?,"designatedRequirement":signer,"files":files.len()}),
    )
}

pub(super) fn selected(commit: &str, expected: &Value) -> Result<Option<Archive>> {
    let receipt = std::env::var_os("MCU_PREDECESSOR_ARCHIVE_RECEIPT");
    let app = std::env::var_os("MCU_PREDECESSOR_ARCHIVE_APP");
    let Some(receipt) = receipt else {
        ensure!(
            app.is_none(),
            "MCU_PREDECESSOR_ARCHIVE_APP requires MCU_PREDECESSOR_ARCHIVE_RECEIPT"
        );
        return Ok(None);
    };
    let receipt = PathBuf::from(receipt).canonicalize()?;
    let app = app
        .map(PathBuf::from)
        .unwrap_or_else(|| receipt.parent().unwrap().join(crate::package::APP_NAME))
        .canonicalize()?;
    let proof = verify(commit, &app, &receipt)?;
    ensure!(
        &proof["designatedRequirement"] == expected,
        "historical archive was signed for a different candidate identity"
    );
    Ok(Some(Archive { app, proof }))
}
