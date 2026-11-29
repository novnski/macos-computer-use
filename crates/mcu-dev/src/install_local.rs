//! Explicit local installation: hands the built signed app to its own transactional installer.
//! Ordinary builds never run this command.

use anyhow::{Context, Result, bail, ensure};
use std::{
    ffi::{OsStr, OsString},
    fs,
    os::unix::process::{CommandExt, ExitStatusExt},
    path::Path,
    process::Command,
};

pub const USAGE: &str = "usage: mcu-dev install-local --source-checkout ROOT \
     --caller-cf-user-text-encoding absent|set VALUE [--] [installer arguments]";

const TEXT_ENCODING: &str = "__CF_USER_TEXT_ENCODING";

/// Runs the raw command line that follows `install-local` and returns the exit status to use.
///
/// The bootstrap script supplies the five leading fields. The checkout is always explicit:
/// the original launcher took it from its own location and never from the caller's working
/// directory. `VALUE` is the caller's `__CF_USER_TEXT_ENCODING` and is empty when absent.
/// The original runtime removed one leading `--` and forwarded every later argument,
/// including ones that look like driver options.
pub fn dispatch(args: &[OsString]) -> Result<i32> {
    let [checkout, root, encoding, state, value, arguments @ ..] = args else {
        bail!(USAGE)
    };
    ensure!(
        checkout == "--source-checkout" && encoding == "--caller-cf-user-text-encoding",
        USAGE
    );
    let text_encoding = match state.to_str() {
        Some("set") => Some(value.as_os_str()),
        Some("absent") if value.is_empty() => None,
        _ => bail!(USAGE),
    };
    let arguments = match arguments {
        [separator, rest @ ..] if separator == "--" => rest,
        all => all,
    };
    let root = Path::new(root)
        .canonicalize()
        .with_context(|| format!("Resolving source checkout {}", root.to_string_lossy()))?;
    run(&root, arguments, text_encoding)
}

/// Installs the app built in the canonical checkout `root`, passing `args` to its installer.
///
/// `text_encoding` is the caller's `__CF_USER_TEXT_ENCODING`, or `None` when it had none.
/// Returns the installer's exit code, or 128 plus the number of the signal that ended it.
pub fn run<S: AsRef<OsStr>>(root: &Path, args: &[S], text_encoding: Option<&OsStr>) -> Result<i32> {
    let app = root.join("build/macOS Computer Use Worker.app");
    let cli = app.join("Contents/MacOS/mcu");
    ensure!(
        cli.exists(),
        "Build the signed Rust app with bun run build before installing it"
    );
    let mut installer = Command::new(&cli);
    installer
        .arg("install")
        .arg(&app)
        // The original launcher decoded each argument as UTF-8 and substituted U+FFFD.
        .args(
            args.iter()
                .map(|arg| arg.as_ref().to_string_lossy().into_owned()),
        )
        .current_dir(root);
    // CoreFoundation, which this driver links, adds the variable before `main` runs and
    // replaces a value it rejects. Every other variable is inherited as it is.
    match text_encoding {
        Some(value) => installer.env(TEXT_ENCODING, value),
        None => installer.env_remove(TEXT_ENCODING),
    };
    // SAFETY: `signal` is async-signal-safe and the closure allocates nothing.
    unsafe {
        installer.pre_exec(|| {
            // The installer starts with default dispositions even when the caller ignores some.
            // macOS numbers its signals 1 through 31.
            for signal in 1..32 {
                libc::signal(signal, libc::SIG_DFL);
            }
            Ok(())
        });
    }
    keep_standard_streams_only();
    let status = installer
        .status()
        .with_context(|| format!("Starting {}", cli.display()))?;
    Ok(status
        .code()
        .unwrap_or_else(|| 128 + status.signal().unwrap_or(0)))
}

/// The installer inherits standard input, output and error. A caller's other descriptors,
/// such as workflow locks, must not reach it or the worker it may restart.
fn keep_standard_streams_only() {
    let open: Vec<i32> = match fs::read_dir("/dev/fd") {
        Ok(entries) => entries
            .filter_map(|entry| entry.ok()?.file_name().to_str()?.parse().ok())
            .collect(),
        // SAFETY: reads the size of this process's descriptor table.
        Err(_) => (3..unsafe { libc::getdtablesize() }).collect(),
    };
    for descriptor in open.into_iter().filter(|descriptor| *descriptor > 2) {
        // SAFETY: sets one flag; a descriptor that has since closed only reports EBADF.
        unsafe { libc::fcntl(descriptor, libc::F_SETFD, libc::FD_CLOEXEC) };
    }
}
