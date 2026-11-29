//! Frozen VM storage limits. Environment overrides may lower a ceiling.
use anyhow::{Context, Result, bail};
use std::env;
pub const STORE: &str = "MCU_ARTIFACT_STORE_MAX_BYTES";
pub const RUN: &str = "MCU_ARTIFACT_RUN_MAX_BYTES";
pub const METADATA: &str = "MCU_ARTIFACT_METADATA_MAX_BYTES";
pub const RUN_METADATA: &str = "MCU_ARTIFACT_RUN_METADATA_MAX_BYTES";
pub const SESSION: &str = "MCU_ARTIFACT_SESSION_MAX_BYTES";
const GIB: u64 = 1 << 30;
const LIMITS: [(&str, u64); 5] = [
    (STORE, 8 * GIB),
    (RUN, 2 * GIB),
    (METADATA, 2 * GIB),
    (RUN_METADATA, GIB / 4),
    (SESSION, 2 * GIB),
];
fn parse(s: &str, ceiling: u64) -> Option<u64> {
    let s = s.trim_matches(|c: char| c == '\u{feff}' || c.is_whitespace() && c != '\u{85}');
    let base = match s.as_bytes().get(..2) {
        Some(b"0x" | b"0X") => Some(16),
        Some(b"0o" | b"0O") => Some(8),
        Some(b"0b" | b"0B") => Some(2),
        _ => None,
    };
    let n = if let Some(base) = base {
        let digits = &s[2..];
        if digits.is_empty() || !digits.chars().all(|c| c.is_digit(base)) {
            return None;
        }
        u64::from_str_radix(digits, base).ok()? as f64
    } else {
        s.parse::<f64>().ok()?
    };
    (n.fract() == 0.0 && (1.0..=ceiling as f64).contains(&n)).then_some(n as u64)
}
pub fn limit(key: &str) -> Result<u64> {
    let Some((_, ceiling)) = LIMITS.iter().find(|(name, _)| *name == key) else {
        bail!("unknown artifact budget {key}")
    };
    match env::var_os(key) {
        None => Ok(*ceiling),
        Some(v) => v
            .to_str()
            .and_then(|s| parse(s, *ceiling))
            .with_context(|| format!("invalid {key}: must be 1..{ceiling}")),
    }
}
pub fn environment() -> Result<Vec<String>> {
    LIMITS
        .iter()
        .filter(|(key, _)| env::var_os(key).is_some())
        .map(|(key, _)| Ok(format!("export {key}={}", limit(key)?)))
        .collect()
}
