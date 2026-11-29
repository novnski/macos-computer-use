//! The suite's own digest and file hash. Nothing here comes from the controller: the canonical
//! form is written out again and SHA-256 is the system `shasum`.
use anyhow::{Context, Result, bail, ensure};
use serde_json::Value;
use std::{
    io::Write,
    process::{Command, Stdio},
};

/// SHA-256 of bytes, as lowercase hex.
pub(crate) fn sha256(bytes: &[u8]) -> Result<String> {
    let mut child = Command::new("/usr/bin/shasum")
        .args(["-a", "256"])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .context("starting /usr/bin/shasum")?;
    child
        .stdin
        .take()
        .context("shasum has no standard input")?
        .write_all(bytes)?;
    let output = child.wait_with_output()?;
    ensure!(output.status.success(), "shasum failed");
    let text = String::from_utf8(output.stdout)?;
    let digest = text
        .split_whitespace()
        .next()
        .context("shasum printed nothing")?;
    ensure!(
        digest.len() == 64 && digest.bytes().all(|byte| byte.is_ascii_hexdigit()),
        "shasum printed {digest}"
    );
    Ok(digest.to_owned())
}

/// The canonical text behind a digest: keys in order, no spaces, lists in their own order.
/// Numbers are written as JSON writes them. A number that JavaScript and this writer would
/// print differently (an exponent form) is refused instead of guessed.
fn canonical(value: &Value, out: &mut String) -> Result<()> {
    match value {
        Value::Array(list) => {
            out.push('[');
            for (index, item) in list.iter().enumerate() {
                if index > 0 {
                    out.push(',');
                }
                canonical(item, out)?;
            }
            out.push(']');
        }
        Value::Object(members) => {
            let mut keys: Vec<&String> = members.keys().collect();
            // JavaScript sorts by UTF-16 code unit.
            keys.sort_by(|left, right| left.encode_utf16().cmp(right.encode_utf16()));
            out.push('{');
            for (index, key) in keys.into_iter().enumerate() {
                if index > 0 {
                    out.push(',');
                }
                out.push_str(&serde_json::to_string(key)?);
                out.push(':');
                canonical(&members[key], out)?;
            }
            out.push('}');
        }
        Value::Number(number) => {
            // JavaScript prints a whole number without a fraction, whatever its JSON spelling.
            let whole = number
                .as_f64()
                .filter(|value| number.is_f64() && value.fract() == 0.0 && value.abs() < 1e15);
            let text = whole.map_or_else(|| number.to_string(), |value| format!("{value:.0}"));
            if text.contains(['e', 'E']) {
                bail!("the suite's digest does not cover the number {text}");
            }
            out.push_str(&text);
        }
        other => out.push_str(&serde_json::to_string(other)?),
    }
    Ok(())
}

/// The digest the controller must have recorded for this content.
pub(crate) fn digest(value: &Value) -> Result<String> {
    let mut text = String::new();
    canonical(value, &mut text)?;
    sha256(text.as_bytes())
}
