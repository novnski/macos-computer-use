//! Builds the offscreen design renderer, renders every prototype in both design generations and
//! exports the Icon Composer documents with ictool. Nothing is shown on screen and nothing takes
//! focus: the renderer runs with the prohibited activation policy and draws with cacheDisplay.
//!
//!   mcu-dev design-render            # everything
//!   mcu-dev design-render -- 3 5A    # only scenes whose id starts with 3 or 5A
use anyhow::{Context, Result, bail, ensure};
use std::{
    cmp::Ordering,
    env,
    ffi::{OsStr, OsString, c_char, c_void},
    fs, io,
    os::unix::ffi::OsStrExt,
    path::{Path, PathBuf},
    process::{Child, Command, ExitStatus, Stdio},
    sync::mpsc,
    thread,
};

const USAGE: &str = "usage: mcu-dev design-render [--source-checkout ROOT] [-- SCENE...]";
const ICTOOL: &str =
    "/Applications/Xcode.app/Contents/Applications/Icon Composer.app/Contents/Executables/ictool";
const RENDITIONS: [&str; 6] = [
    "Default",
    "Dark",
    "TintedLight",
    "TintedDark",
    "ClearLight",
    "ClearDark",
];

// The system ICU. The SDK ships only part of ICU's C headers, so the collation entry points are
// declared here from the stable ICU C API (unicode/ucol.h).
#[link(name = "icucore")]
unsafe extern "C" {
    fn ucol_open(locale: *const c_char, status: *mut i32) -> *mut c_void;
    fn ucol_setAttribute(collator: *mut c_void, attribute: i32, value: i32, status: *mut i32);
    fn ucol_strcoll(
        collator: *const c_void,
        source: *const u16,
        source_length: i32,
        target: *const u16,
        target_length: i32,
    ) -> i32;
    fn ucol_close(collator: *mut c_void);
}
const UCOL_NORMALIZATION_MODE: i32 = 4;
const UCOL_ON: i32 = 17;

/// Orders names the way `localeCompare` does in `en-US`, the order the sources have always been
/// passed to the compiler: case and accents only separate otherwise equal names.
struct Collator(*mut c_void);

impl Collator {
    fn open() -> Result<Self> {
        let mut status = 0;
        // SAFETY: the locale is a NUL-terminated literal and `status` outlives both calls.
        let collator = unsafe { ucol_open(c"en_US".as_ptr(), &mut status) };
        ensure!(
            status <= 0 && !collator.is_null(),
            "ICU collation is unavailable (status {status})"
        );
        let collator = Self(collator);
        // Canonically equivalent names compare equal, as `localeCompare` requires.
        // SAFETY: the collator was opened above and is closed only by `drop`.
        unsafe { ucol_setAttribute(collator.0, UCOL_NORMALIZATION_MODE, UCOL_ON, &mut status) };
        ensure!(
            status <= 0,
            "ICU collation rejected normalization (status {status})"
        );
        Ok(collator)
    }

    fn compare(&self, a: &[u16], b: &[u16]) -> Ordering {
        // SAFETY: both slices are valid for the lengths passed; a file name fits in an i32.
        unsafe {
            ucol_strcoll(
                self.0,
                a.as_ptr(),
                a.len() as i32,
                b.as_ptr(),
                b.len() as i32,
            )
        }
        .cmp(&0)
    }
}

impl Drop for Collator {
    fn drop(&mut self) {
        // SAFETY: `self.0` came from `ucol_open` and is closed exactly once.
        unsafe { ucol_close(self.0) }
    }
}

fn words(parts: &[&str]) -> Vec<OsString> {
    parts.iter().map(OsString::from).collect()
}

fn swift_files(root: &Path, dir: &Path, order: &Collator, files: &mut Vec<OsString>) -> Result<()> {
    let mut entries = Vec::new();
    for entry in fs::read_dir(root.join(dir)).with_context(|| format!("read {}", dir.display()))? {
        let entry = entry?;
        let name = entry.file_name();
        let key: Vec<u16> = name.to_string_lossy().encode_utf16().collect();
        // A symlink is never a directory here, so it is compiled only when named like a source.
        entries.push((key, dir.join(name), entry.file_type()?.is_dir()));
    }
    entries.sort_by(|a, b| order.compare(&a.0, &b.0));
    for (_, path, directory) in entries {
        if directory {
            swift_files(root, &path, order, files)?;
        } else if path.as_os_str().as_bytes().ends_with(b".swift") {
            files.push(path.into());
        }
    }
    Ok(())
}

fn start(root: &Path, command: &[OsString]) -> Result<Child> {
    Command::new(&command[0])
        .args(&command[1..])
        .current_dir(root)
        .stdin(Stdio::null())
        .spawn()
        .with_context(|| format!("start {}", command[0].to_string_lossy()))
}

fn finish(status: io::Result<ExitStatus>, command: &[OsString]) -> Result<()> {
    if status?.success() {
        return Ok(());
    }
    let line: Vec<_> = command.iter().map(|part| part.to_string_lossy()).collect();
    bail!("Failed: {}", line.join(" "))
}

fn run_command(root: &Path, command: &[OsString]) -> Result<()> {
    finish(start(root, command)?.wait(), command)
}

fn render(binary: &Path, out: &Path, generation: &str, only: Option<&str>) -> Vec<OsString> {
    let mut command: Vec<OsString> = vec![binary.into(), "--out".into(), out.into()];
    command.extend(words(&["--generation", generation]));
    if let Some(only) = only {
        command.extend(words(&["--only", only]));
    }
    command
}

/// Command-line entry. Only what follows `--` selects scenes, so a scene id may look like any
/// option, including `--source-checkout`.
pub fn command(args: &[String]) -> Result<()> {
    let (root, rest) = match args {
        [flag, root, rest @ ..] if flag == "--source-checkout" => (PathBuf::from(root), rest),
        _ => (env::current_dir()?, args),
    };
    let scenes = match rest {
        [] => rest,
        [boundary, scenes @ ..] if boundary == "--" => scenes,
        _ => bail!(USAGE),
    };
    run(&root.canonicalize()?, scenes)
}

/// Every argument is a scene id prefix. `root` is the checkout that holds `design/`.
pub fn run(root: &Path, args: &[String]) -> Result<()> {
    let root = std::path::absolute(root)?;
    let out = root.join("design/gallery/img");
    let bin = root.join("build/design");
    let renderer = bin.join("design-render");
    let legacy = bin.join("design-render-legacy");

    fs::create_dir_all(&bin)?;
    fs::create_dir_all(&out)?;
    // The deployment target is the product's (14.2), so every macOS 26 API needs its availability check.
    let arch = if cfg!(target_arch = "aarch64") {
        "arm64"
    } else {
        "x86_64"
    };
    let mut compile = words(&[
        "xcrun",
        "swiftc",
        "-swift-version",
        "5",
        "-Onone",
        "-target",
        &format!("{arch}-apple-macos14.2"),
        "-framework",
        "AppKit",
        "-framework",
        "SwiftUI",
    ]);
    let order = Collator::open()?;
    for dir in ["design/Kit", "design/Prototypes", "design/Render"] {
        swift_files(&root, Path::new(dir), &order, &mut compile)?;
    }
    compile.extend(["-o".into(), OsString::from(&renderer)]);
    run_command(&root, &compile)?;
    // A copy that claims the macOS 15 SDK, so AppKit draws the Sonoma/Sequoia control set.
    if let Err(error) = fs::remove_file(&legacy)
        && error.kind() != io::ErrorKind::NotFound
    {
        return Err(error).with_context(|| format!("remove {}", legacy.display()));
    }
    let mut relabel = words(&[
        "vtool",
        "-set-build-version",
        "macos",
        "14.2",
        "15.0",
        "-replace",
        "-output",
    ]);
    relabel.extend([&legacy, &renderer].map(OsString::from));
    run_command(&root, &relabel)?;
    let mut sign = words(&["codesign", "-f", "-s", "-"]);
    sign.push(OsString::from(&legacy));
    run_command(&root, &sign)?;

    let wants_icons = args.is_empty() || args.iter().any(|id| id.starts_with('1'));
    if wants_icons {
        // Icon documents and legacy icons first: later scenes show the rendered icon.
        run_command(&root, &render(&renderer, &out, "tahoe", Some("1-icons")))?;
        let icons = root.join("design/Icons");
        fs::create_dir_all(icons.join("renders"))?;
        let documents = fs::read_dir(&icons)?.collect::<io::Result<Vec<_>>>()?;
        for document in documents {
            let entry = document.file_name();
            let Some(name) = entry.as_bytes().strip_suffix(b".icon") else {
                continue;
            };
            for rendition in RENDITIONS {
                let mut image = OsStr::from_bytes(name).to_os_string();
                image.push(format!("-{rendition}.png"));
                let mut export: Vec<OsString> = vec![
                    ICTOOL.into(),
                    icons.join(&entry).into(),
                    "--export-image".into(),
                    "--output-file".into(),
                    icons.join("renders").join(image).into(),
                ];
                export.extend(words(&[
                    "--platform",
                    "macOS",
                    "--rendition",
                    rendition,
                    "--width",
                    "1024",
                    "--height",
                    "1024",
                    "--scale",
                    "1",
                    "--design-generation",
                    "27",
                ]));
                if rendition.starts_with("Tinted") {
                    export.extend(words(&["--tint-color", "0.58", "--tint-strength", "0.8"]));
                }
                run_command(&root, &export)?;
            }
        }
    }
    let rest: Vec<&str> = args
        .iter()
        .filter(|id| !id.starts_with('1'))
        .map(String::as_str)
        .collect();
    if args.is_empty() || !rest.is_empty() {
        let only = (!args.is_empty()).then(|| rest.join(","));
        // Both generations start before either is checked. The first failure ends the run
        // without waiting for, or stopping, the other renderer.
        let renders = [(&renderer, "tahoe"), (&legacy, "legacy")].map(|(binary, generation)| {
            let command = render(binary, &out, generation, only.as_deref());
            (start(&root, &command), command)
        });
        let (results, completed) = mpsc::channel();
        for (child, command) in renders {
            let mut child = child?;
            let results = results.clone();
            thread::spawn(move || results.send(finish(child.wait(), &command)));
        }
        drop(results);
        for result in completed {
            result?;
        }
    }
    if wants_icons {
        run_command(&root, &render(&renderer, &out, "tahoe", Some("1-sheet")))?;
    }
    // Contact sheets last: they read the renders of both generations.
    run_command(&root, &render(&renderer, &out, "tahoe", Some("9-sheets")))
}
