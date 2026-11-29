//! Independent readback for image files a suite already holds.
//!
//! A suite compares what the product says about an image (type, width, height) with what a
//! separate reader finds in the bytes. This is that reader for PNG, JPEG, GIF and WebP, by the
//! rules of the frozen TypeScript comparator and with its error wording. It uses neither the
//! product's image crate nor the decoders that crate is built on, and it never captures, sends
//! input or talks to the product: it reads the bytes it is given.
//!
//! The operating system's decoder can be asked about the same file as a second witness; whether
//! a file is a complete image is decided by the structure check alone, as the comparator does.

mod container;
mod structure;

use std::{
    fs,
    io::{self, Read},
    path::Path,
    process::Command,
};

use anyhow::{Result, bail, ensure};
use serde_json::{Value, json};

use crate::guest;
pub use structure::ImageInfo;

/// Largest image the standard-input reader accepts.
const MAX_INPUT_BYTES: u64 = 64 * 1024 * 1024;

/// Checks that `bytes` are one complete image and returns what the file declares.
pub fn validate(bytes: &[u8]) -> Result<ImageInfo> {
    structure::inspect(bytes)
}

/// What the operating system's decoder reads from the file at `path`.
pub fn decoder_reading(path: &Path) -> Result<ImageInfo> {
    let output = Command::new("/usr/bin/sips")
        .args(["-g", "format", "-g", "pixelWidth", "-g", "pixelHeight"])
        .arg(path)
        .output()?;
    ensure!(
        output.status.success(),
        "the system decoder refused the file: {}",
        String::from_utf8_lossy(&output.stderr).trim()
    );
    let text = String::from_utf8_lossy(&output.stdout);
    let property = |name: &str| {
        text.lines().find_map(|line| {
            line.trim()
                .strip_prefix(name)?
                .strip_prefix(": ")
                .map(str::to_owned)
        })
    };
    let (Some(format), Some(width), Some(height)) = (
        property("format"),
        property("pixelWidth"),
        property("pixelHeight"),
    ) else {
        bail!("the system decoder reported no format or size")
    };
    let mime = match format.as_str() {
        "png" => "image/png",
        "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        other => bail!("the system decoder reports format {other}"),
    };
    Ok(ImageInfo {
        mime,
        width: width.parse()?,
        height: height.parse()?,
    })
}

/// Reads the file both ways and returns the result only when they agree.
pub fn read_file(path: &Path) -> Result<ImageInfo> {
    let declared = validate(&fs::read(path)?)?;
    let decoded = decoder_reading(path)?;
    ensure!(
        declared == decoded,
        "the file declares {declared:?} but the system decoder reads {decoded:?}"
    );
    Ok(declared)
}

fn reading(result: &Result<ImageInfo>) -> Value {
    match result {
        Ok(info) => json!({
            "ok": true, "mimeType": info.mime, "width": info.width, "height": info.height
        }),
        Err(error) => json!({"ok": false, "reason": error.to_string()}),
    }
}

/// Guest entry.
///
/// `- -` reads one image from standard input, at most 64 MiB, and prints one JSON line:
/// `{"ok":true,"mimeType":..,"width":..,"height":..}` or `{"ok":false,"reason":..}`. A file that
/// is not a complete image is an answer, not a failure of the command.
///
/// Otherwise `manifest` names files, one path per line, and one JSON line per file is written to
/// `out`. The system decoder is asked about each file too, unless the manifest's first line is
/// `# structure-only`. A file is accepted when its structure is complete and, where the decoder
/// was asked, the decoder reads the same type and size.
pub fn run(manifest: &Path, out: &Path) -> Result<()> {
    guest::require_vm("image-readback")?;
    if manifest == Path::new("-") {
        ensure!(
            out == Path::new("-"),
            "the standard-input reader prints to standard output: pass - -"
        );
        let mut bytes = Vec::new();
        io::stdin()
            .lock()
            .take(MAX_INPUT_BYTES + 1)
            .read_to_end(&mut bytes)?;
        ensure!(
            bytes.len() as u64 <= MAX_INPUT_BYTES,
            "the image is larger than {MAX_INPUT_BYTES} bytes"
        );
        println!("{}", reading(&structure::inspect(&bytes)));
        return Ok(());
    }
    let listing = fs::read_to_string(manifest)?;
    let structure_only = listing.lines().next() == Some("# structure-only");
    let mut lines = String::new();
    for name in listing
        .lines()
        .filter(|line| !line.is_empty() && !line.starts_with('#'))
    {
        let path = Path::new(name);
        let bytes = fs::read(path)?;
        let format = structure::format_of(&bytes);
        let declared = structure::inspect(&bytes);
        let decoded = (!structure_only).then(|| decoder_reading(path));
        let accepted = match (&declared, &decoded) {
            (Ok(_), None) => true,
            (Ok(a), Some(Ok(b))) => a == b,
            _ => false,
        };
        let row = json!({
            "file": name,
            "bytes": bytes.len(),
            "inScope": format.is_some(),
            "format": format,
            "structure": reading(&declared),
            "decoder": decoded.as_ref().map(reading),
            "accepted": accepted,
        });
        lines.push_str(&serde_json::to_string(&row)?);
        lines.push('\n');
    }
    fs::write(out, lines)?;
    Ok(())
}
