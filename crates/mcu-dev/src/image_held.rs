//! `mcu-dev image-held LENGTH`: one image a caller already holds in memory, sent on standard input
//! with its exact length, and checked by the frozen comparator's rules (`mcu_e2e::image_readback`).
//! It prints one JSON line, `{"ok":true,"mimeType":..,"width":..,"height":..}` or
//! `{"ok":false,"reason":..}`; bytes that are not one complete image are an answer, not a failure.
//!
//! The bytes stay in the pipe and in memory: nothing is written to disk. A length above the
//! largest buffer JavaScript can hold, a missing byte or an extra byte fails the command. The
//! reader's own limits on decoded image size still apply.
use std::io::{self, Read};

use anyhow::{Context, Result, bail, ensure};
use serde_json::json;

/// `Number.MAX_SAFE_INTEGER`: no Node or Bun `Buffer` is longer.
const MAX_HELD_BYTES: u64 = (1 << 53) - 1;

pub(super) fn run(args: &[String]) -> Result<()> {
    let [length] = args else {
        bail!("usage: mcu-dev image-held LENGTH");
    };
    let length: u64 = length.parse().context("LENGTH must be a byte count")?;
    ensure!(
        length <= MAX_HELD_BYTES,
        "{length} bytes is more than a held buffer can be"
    );
    // One byte more than announced is read, so that an over-long input is noticed.
    let mut bytes = Vec::new();
    io::stdin()
        .lock()
        .take(length + 1)
        .read_to_end(&mut bytes)?;
    ensure!(
        bytes.len() as u64 == length,
        "the caller announced {length} bytes and sent {}",
        bytes.len()
    );
    let answer = match mcu_e2e::image_readback::validate(&bytes) {
        Ok(info) => json!({
            "ok": true, "mimeType": info.mime, "width": info.width, "height": info.height
        }),
        Err(error) => json!({"ok": false, "reason": error.to_string()}),
    };
    println!("{answer}");
    Ok(())
}
