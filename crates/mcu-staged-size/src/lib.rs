//! Check the indexed blobs of a commit, including alternate indexes used by Git hooks.
use std::{
    ffi::OsStr,
    io::Write,
    os::unix::ffi::OsStrExt,
    path::Path,
    process::{Command, Output, Stdio},
};

type Result<T> = std::result::Result<T, Box<dyn std::error::Error>>;

const BYTE_LIMIT: u64 = 20_000;
const LOCKFILES: &[&str] = &[
    "Cargo.lock",
    "Gemfile.lock",
    "Package.resolved",
    "Pipfile.lock",
    "Podfile.lock",
    "bun.lock",
    "bun.lockb",
    "composer.lock",
    "go.sum",
    "package-lock.json",
    "pnpm-lock.yaml",
    "poetry.lock",
    "uv.lock",
    "yarn.lock",
];
fn generated(name: &[u8]) -> bool {
    let mut components = name.rsplit(|&b| b == b'/');
    let file = components.next().unwrap_or_default();
    if name
        .split(|&b| b == b'/')
        .any(|part| matches!(part, b"generated" | b"__generated__" | b"codegen"))
    {
        return true;
    }
    for marker in [b".gen.".as_slice(), b".generated.".as_slice()] {
        if file
            .windows(marker.len())
            .take(file.len().saturating_sub(marker.len()))
            .any(|part| part == marker)
        {
            return true;
        }
    }
    name.strip_prefix(b"docs/research-map/")
        .is_some_and(|entry| {
            matches!(
                entry,
                b"FEATURES.md" | b"features.json" | b"provenance.json" | b"source-files.tsv"
            ) || (!entry.contains(&b'/')
                && entry.starts_with(b"native-")
                && entry.ends_with(b".tsv")
                && entry.len() > b"native-.tsv".len())
        })
}

fn checked(output: Output, operation: &str) -> Result<Vec<u8>> {
    if !output.status.success() {
        return Err(format!(
            "git {operation} failed: {}",
            String::from_utf8_lossy(&output.stderr).trim()
        )
        .into());
    }
    Ok(output.stdout)
}

fn advice(path: &Path) -> &'static str {
    let path_text = path.as_os_str().as_bytes();
    if path_text.starts_with(b"e2e/")
        || path_text.ends_with(b".test.ts")
        || path_text.ends_with(b".spec.ts")
    {
        return "Split scenarios by behavior into focused E2E files/suites, preserving shared fixture helpers and one repeatable artifact per suite.";
    }
    match path
        .extension()
        .unwrap_or_default()
        .to_ascii_lowercase()
        .as_bytes()
    {
        b"ts" | b"tsx" | b"js" | b"jsx" => {
            "Extract cohesive types, helpers, and feature handlers into named modules; keep the original file as a small entry point that imports/re-exports them."
        }
        b"swift" => {
            "Move each cohesive type or extension into its own Swift file; keep shared internal types in a narrowly named support file."
        }
        b"md" => {
            "Split major sections into topic-focused Markdown files and replace the original body with a short linked index/overview."
        }
        _ => {
            "Split the file along cohesive feature/data boundaries; leave a small index or entry file that composes the new files without duplicating content."
        }
    }
}

fn grouped(bytes: u64) -> String {
    let digits = bytes.to_string();
    let mut text = String::new();
    for (i, ch) in digits.chars().enumerate() {
        if i > 0 && (digits.len() - i).is_multiple_of(3) {
            text.push(',');
        }
        text.push(ch);
    }
    text
}

fn report(files: &[(&Path, u64)]) {
    let count = files.len();
    let noun = if count == 1 { "file is" } else { "files are" };
    eprintln!(
        "\nCommit blocked: {count} staged authored {noun} over 5,000 tokens (20,000 bytes at bytes/4).\n"
    );
    for &(path, bytes) in files {
        let whole = bytes / 4;
        let fraction = match bytes % 4 {
            0 => "",
            1 => ".25",
            2 => ".50",
            _ => ".75",
        };
        eprintln!(
            "- {}: {} bytes = {whole}{fraction} tokens",
            path.display(),
            grouped(bytes)
        );
        eprintln!("  Split it: {}", advice(path));
    }
    eprintln!(
        "\nHow to fix the commit:\n\
        1. Unstage the oversized file: git restore --staged -- <file>\n\
        2. Split it using the guidance above; do not duplicate the same implementation across files.\n\
        3. Stage every new module plus the smaller original file.\n\
        4. Review the staged result with: git diff --cached --stat && git diff --cached\n\
        5. Commit again; the hook checks the staged blobs only, so unstaged work is not measured.\n\n\
        Generated outputs and lockfiles must use the explicit exclusions in crates/mcu-staged-size/src/lib.rs; do not bypass the limit by renaming authored files.\n"
    );
}

fn check(dir: &Path) -> Result<bool> {
    let repo = Command::new("git")
        .current_dir(dir)
        .args(["rev-parse", "--show-toplevel"])
        .output()?;
    if !repo.status.success() {
        return Err("not inside a Git worktree".into());
    }
    let root = Path::new(OsStr::from_bytes(
        repo.stdout.strip_suffix(b"\n").unwrap_or(&repo.stdout),
    ));
    let git = || {
        let mut cmd = Command::new("git");
        cmd.current_dir(root);
        cmd
    };
    let raw = checked(
        git()
            .args([
                "diff",
                "--cached",
                "--raw",
                "--no-abbrev",
                "--diff-filter=ACMR",
                "-z",
            ])
            .output()?,
        "diff --cached",
    )?;
    let mut fields = raw.strip_suffix(&[0]).unwrap_or(&raw).split(|&b| b == 0);
    let mut indexed = Vec::new();
    while let Some(header) = fields.next().filter(|s| !s.is_empty()) {
        let columns: Vec<_> = header.split(|&b| b == b' ').collect();
        if columns.len() != 5 || !header.starts_with(b":") {
            return Err("unexpected staged diff header".into());
        }
        let mut name = fields.next().ok_or("missing staged path")?;
        if matches!(columns[4].first(), Some(b'R' | b'C')) {
            name = fields.next().ok_or("missing staged destination")?;
        }
        let path = Path::new(OsStr::from_bytes(name));
        if columns[1] != b"160000"
            && !generated(name)
            && !path
                .file_name()
                .and_then(OsStr::to_str)
                .is_some_and(|s| LOCKFILES.contains(&s))
        {
            indexed.push((columns[3], path));
        }
    }
    if indexed.is_empty() {
        return Ok(true);
    }

    let mut input = Vec::new();
    for (oid, _) in &indexed {
        input.extend_from_slice(oid);
        input.push(b'\n');
    }
    let mut child = git()
        .args(["cat-file", "--batch-check=%(objectsize)"])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()?;
    let mut stdin = child.stdin.take().ok_or("missing git stdin")?;
    // Drain stdout while feeding IDs, including when both pipes fill on large commits.
    let sizes = std::thread::scope(|scope| -> Result<Vec<u8>> {
        let write =
            std::thread::Builder::new().spawn_scoped(scope, move || stdin.write_all(&input));
        let output = child.wait_with_output()?;
        let sizes = checked(output, "cat-file --batch-check")?;
        write?.join().map_err(|_| "git input writer failed")??;
        Ok(sizes)
    })?;
    let mut sizes = std::str::from_utf8(&sizes)?.lines();
    let mut oversized = Vec::new();
    for (_, path) in indexed {
        let bytes: u64 = sizes
            .next()
            .ok_or("missing staged size")?
            .parse()
            .map_err(|_| format!("invalid staged size for {}", path.display()))?;
        if bytes > BYTE_LIMIT {
            let stat = checked(
                git()
                    .args([
                        "--literal-pathspecs",
                        "diff",
                        "--cached",
                        "--numstat",
                        "-z",
                        "--",
                    ])
                    .arg(path)
                    .output()?,
                "diff --cached --numstat",
            )?;
            if !stat.starts_with(b"-\t-\t") {
                oversized.push((path, bytes));
            }
        }
    }
    if sizes.next().is_some() {
        return Err("unexpected extra staged size".into());
    }
    if oversized.is_empty() {
        return Ok(true);
    }
    report(&oversized);
    Ok(false)
}

pub fn run(dir: &Path) -> i32 {
    match check(dir) {
        Ok(true) => 0,
        Ok(false) => 1,
        Err(e) => {
            eprintln!("pre-commit staged-size check failed: Error: {e:#}");
            2
        }
    }
}
