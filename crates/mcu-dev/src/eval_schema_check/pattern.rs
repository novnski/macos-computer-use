//! The two string checks of the schema subset: `format: "uuid"` and `pattern`, the latter only in
//! a subset of regular expressions that means the same in JavaScript and in the regex crate.
use anyhow::{Result, anyhow, ensure};
use regex::Regex;

/// `/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i`.
pub(super) fn uuid(text: &str) -> bool {
    text.len() == 36
        && text.bytes().enumerate().all(|(i, b)| {
            if matches!(i, 8 | 13 | 18 | 23) {
                b == b'-'
            } else {
                b.is_ascii_hexdigit()
            }
        })
}

/// `new RegExp(pattern)`, for patterns whose meaning is the same in both engines. Every atom of
/// the accepted subset matches one ASCII character, so UTF-16 code units and Unicode scalar
/// values give the same answer; escapes, `.`, negated classes, lookaround, backreferences,
/// flags and the forms JavaScript reads leniently are refused rather than guessed.
pub(super) fn compile(pattern: &str) -> Result<Regex> {
    let refuse = |why: &str| anyhow!("pattern {pattern:?} is outside the supported subset: {why}");
    let bytes = pattern.as_bytes();
    let mut i = 0;
    let mut quantifiable = false;
    while i < bytes.len() {
        let b = bytes[i];
        ensure!((0x20..0x7f).contains(&b), refuse("only printable ASCII"));
        match b {
            b'\\' => return Err(refuse("escapes")),
            b'.' => return Err(refuse("the dot")),
            b']' | b'}' => return Err(refuse("an unpaired bracket")),
            b'^' | b'$' | b'|' => quantifiable = false,
            b'(' => {
                ensure!(bytes.get(i + 1) != Some(&b'?'), refuse("group modifiers"));
                quantifiable = false;
            }
            b')' => quantifiable = true,
            b'[' => {
                let end = pattern[i + 1..]
                    .find(']')
                    .map(|at| i + 1 + at)
                    .ok_or_else(|| refuse("an open class"))?;
                let class = &pattern[i + 1..end];
                ensure!(
                    !class.is_empty() && !class.starts_with('^'),
                    refuse("empty or negated classes")
                );
                ensure!(
                    class
                        .bytes()
                        .all(|b| (0x20..0x7f).contains(&b) && b != b'\\'),
                    refuse("only printable ASCII without escapes in classes")
                );
                ensure!(
                    !class.contains('[') && !["&&", "--", "~~"].iter().any(|op| class.contains(op)),
                    refuse("class set operators")
                );
                i = end;
                quantifiable = true;
            }
            b'*' | b'+' | b'?' => {
                ensure!(quantifiable, refuse("a quantifier with nothing to repeat"));
                if bytes.get(i + 1) == Some(&b'?') {
                    i += 1;
                }
                quantifiable = false;
            }
            b'{' => {
                let end = pattern[i..]
                    .find('}')
                    .map(|at| i + at)
                    .ok_or_else(|| refuse("a brace that is not a quantifier"))?;
                let inner = &pattern[i + 1..end];
                let (low, high) = inner.split_once(',').unwrap_or((inner, inner));
                let digits = |s: &str| !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit());
                ensure!(
                    quantifiable && digits(low) && (high.is_empty() || digits(high)),
                    refuse("a brace that is not a quantifier")
                );
                if !high.is_empty() {
                    ensure!(
                        low.parse::<u64>().ok() <= high.parse::<u64>().ok(),
                        refuse("a reversed range")
                    );
                }
                i = end;
                if bytes.get(i + 1) == Some(&b'?') {
                    i += 1;
                }
                quantifiable = false;
            }
            _ => quantifiable = true,
        }
        i += 1;
    }
    Regex::new(pattern).map_err(|error| refuse(&error.to_string()))
}
