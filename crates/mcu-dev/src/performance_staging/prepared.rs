//! The prepared provenance of a performance candidate.
use super::{
    WORKER_MAIN, contained, digest,
    json::{Json, member, read_json, same, text},
    resolve,
};
use anyhow::{Context, Result, bail, ensure};

/// A list the reference spreads. An empty string spreads to nothing there, so it does here.
fn spread<'a>(value: Option<&'a Json>, what: &str) -> Result<&'a [Json]> {
    match value {
        Some(Json::List(items)) => Ok(items),
        Some(Json::Text(text)) if text.is_empty() => Ok(&[]),
        _ => bail!("provenance {what} is not a list"),
    }
}

/// The provenance gate: the prepared record must describe this candidate and this baseline, and
/// every source file it names must be unchanged.
pub(super) fn verify_prepared(directory: &str, app: &str, baseline_manifest: &str) -> Result<()> {
    let proof = read_json(&format!("{directory}/provenance.json"))?;
    ensure!(
        member(&proof, "version")?.is_some_and(|version| version.is_integer(1)),
        "provenance version is not 1"
    );
    let build = read_json(&format!(
        "{app}/Contents/Resources/rust-build-manifest.json"
    ))?;
    let commit = build.get("source").and_then(|source| source.get("commit"));
    ensure!(
        same(proof.get("candidateSourceCommit"), commit),
        "provenance names another candidate source commit"
    );
    let main = digest(&format!("{app}/{WORKER_MAIN}"))?;
    ensure!(
        text(&proof, "candidateSha256") == Some(main.sha256.as_str()),
        "provenance names another candidate executable"
    );
    ensure!(
        text(&proof, "baselineManifestSha256") == Some(baseline_manifest),
        "provenance names another baseline manifest"
    );
    let gpui = match proof.get("gpui").and_then(|gpui| gpui.get("sourceFiles")) {
        None | Some(Json::Null) => &[],
        listed => spread(listed, "gpui.sourceFiles")?,
    };
    for file in spread(proof.get("sourceFiles"), "sourceFiles")?
        .iter()
        .chain(gpui)
    {
        let path = member(file, "path")?
            .and_then(Json::text)
            .filter(|path| contained(path))
            .context("A provenance source must stay within its directory")?;
        let actual = digest(&resolve(directory, path))?;
        ensure!(
            text(file, "sha256") == Some(actual.sha256.as_str())
                && file
                    .get("bytes")
                    .is_some_and(|b| b.is_integer(actual.bytes)),
            "Provenance source changed: {path}"
        );
    }
    if let Some(probe) = proof.get("telemetryProbe").filter(|probe| probe.truthy()) {
        let file = text(probe, "file").context("provenance telemetry probe names no file")?;
        ensure!(
            text(probe, "sha256") == Some(digest(&resolve(directory, file))?.sha256.as_str()),
            "Provenance telemetry probe changed: {file}"
        );
    }
    Ok(())
}
