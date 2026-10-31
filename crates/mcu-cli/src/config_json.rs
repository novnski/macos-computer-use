use crate::{Failure, Result};
use serde_json::{Value, json};

// Parse JSONC without touching its original bytes. All managed edits target one value span or
// insert one property. Unrelated entries, comments, key order and whitespace survive verbatim.
fn skip(bytes: &[u8], index: &mut usize) -> Result<()> {
    loop {
        while bytes.get(*index).is_some_and(u8::is_ascii_whitespace) {
            *index += 1;
        }
        if bytes.get(*index..*index + 2) == Some(b"//") {
            while bytes.get(*index).is_some_and(|b| *b != b'\n') {
                *index += 1;
            }
        } else if bytes.get(*index..*index + 2) == Some(b"/*") {
            *index += 2;
            while bytes.get(*index..*index + 2) != Some(b"*/") {
                if *index >= bytes.len() {
                    return Err(Failure::new(
                        "config_parse_error",
                        "Unterminated JSON comment",
                        1,
                    ));
                }
                *index += 1;
            }
            *index += 2;
        } else {
            return Ok(());
        }
    }
}
fn string_end(bytes: &[u8], start: usize) -> Result<usize> {
    let mut i = start + 1;
    while let Some(byte) = bytes.get(i) {
        if *byte == b'\\' {
            i += 2;
        } else if *byte == b'"' {
            return Ok(i + 1);
        } else {
            i += 1;
        }
    }
    Err(Failure::new(
        "config_parse_error",
        "Unterminated JSON string",
        1,
    ))
}
fn value_end(bytes: &[u8], start: usize) -> Result<usize> {
    match bytes.get(start) {
        Some(b'"') => string_end(bytes, start),
        Some(b'{') | Some(b'[') => {
            let end = if bytes[start] == b'{' { b'}' } else { b']' };
            let mut i = start + 1;
            loop {
                skip(bytes, &mut i)?;
                if bytes.get(i) == Some(&end) {
                    return Ok(i + 1);
                }
                if bytes.get(i) == Some(&b'"') {
                    i = string_end(bytes, i)?;
                } else if matches!(bytes.get(i), Some(b'{') | Some(b'[')) {
                    i = value_end(bytes, i)?;
                } else if i >= bytes.len() {
                    return Err(Failure::new(
                        "config_parse_error",
                        "Unterminated JSON container",
                        1,
                    ));
                } else {
                    i += 1;
                }
            }
        }
        Some(_) => {
            let mut i = start;
            while bytes
                .get(i)
                .is_some_and(|b| !matches!(b, b',' | b'}' | b']' | b'\n' | b'\r'))
            {
                i += 1;
            }
            Ok(i)
        }
        None => Err(Failure::new("config_parse_error", "Missing JSON value", 1)),
    }
}
fn properties(text: &str, start: usize) -> Result<Vec<(String, usize, usize)>> {
    let bytes = text.as_bytes();
    if bytes.get(start) != Some(&b'{') {
        return Err(Failure::new(
            "config_shape_unsupported",
            "Managed configuration container must be an object",
            1,
        ));
    }
    let mut i = start + 1;
    let mut out = Vec::new();
    loop {
        skip(bytes, &mut i)?;
        if bytes.get(i) == Some(&b'}') {
            return Ok(out);
        }
        if bytes.get(i) != Some(&b'"') {
            return Err(Failure::new(
                "config_parse_error",
                "Object property requires a quoted key",
                1,
            ));
        }
        let end = string_end(bytes, i)?;
        let key: String = serde_json::from_str(&text[i..end])?;
        if out.iter().any(|(existing, _, _)| existing == &key) {
            return Err(Failure::new(
                "config_parse_error",
                "Duplicate JSON property",
                1,
            ));
        }
        i = end;
        skip(bytes, &mut i)?;
        if bytes.get(i) != Some(&b':') {
            return Err(Failure::new(
                "config_parse_error",
                "Missing property colon",
                1,
            ));
        }
        i += 1;
        skip(bytes, &mut i)?;
        let start = i;
        i = value_end(bytes, i)?;
        out.push((key, start, i));
        skip(bytes, &mut i)?;
        match bytes.get(i) {
            Some(b',') => i += 1,
            Some(b'}') => return Ok(out),
            _ => {
                return Err(Failure::new(
                    "config_parse_error",
                    "Missing object delimiter",
                    1,
                ));
            }
        }
    }
}
pub fn parse_jsonc(text: &str) -> Result<Value> {
    let bytes = text.as_bytes();
    let mut cleaned = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'"' {
            let end = string_end(bytes, i)?;
            cleaned.extend_from_slice(&bytes[i..end]);
            i = end;
        } else if bytes.get(i..i + 2) == Some(b"//") || bytes.get(i..i + 2) == Some(b"/*") {
            skip(bytes, &mut i)?;
            cleaned.push(b' ');
        } else {
            cleaned.push(bytes[i]);
            i += 1;
        }
    }
    // JSONC allows trailing commas. Remove them outside strings only.
    let mut i = 0;
    while i < cleaned.len() {
        if cleaned[i] == b'"' {
            i = string_end(&cleaned, i)?;
        } else if cleaned[i] == b',' {
            let mut next = i + 1;
            while cleaned.get(next).is_some_and(u8::is_ascii_whitespace) {
                next += 1;
            }
            if matches!(cleaned.get(next), Some(b'}') | Some(b']')) {
                cleaned[i] = b' ';
            }
            i += 1;
        } else {
            i += 1;
        }
    }
    serde_json::from_slice(&cleaned).map_err(|error| Failure::new("config_parse_error", error, 1))
}
pub fn set_json(text: &str, path: &[&str], new: &Value) -> Result<String> {
    let mut start = 0;
    skip(text.as_bytes(), &mut start)?;
    let properties = properties(text, start)?;
    if let Some((_, begin, end)) = properties.iter().find(|(key, _, _)| key == path[0]) {
        let replacement = if path.len() == 1 {
            serde_json::to_string_pretty(new)?
        } else {
            set_json(&text[*begin..*end], &path[1..], new)?
        };
        return Ok(format!(
            "{}{}{}",
            &text[..*begin],
            replacement,
            &text[*end..]
        ));
    }
    let mut nested = new.clone();
    for key in path[1..].iter().rev() {
        nested = json!({*key:nested});
    }
    let end = value_end(text.as_bytes(), start)? - 1;
    // Insert after the final property, preserving comments following it. Respect an existing
    // trailing comma rather than producing two commas.
    let insertion = if let Some((_, _, last)) = properties.last() {
        *last
    } else {
        start + 1
    };
    let mut after = insertion;
    skip(text.as_bytes(), &mut after)?;
    let trailing = text.as_bytes().get(after) == Some(&b',');
    let separator = if properties.is_empty() || trailing {
        ""
    } else {
        ","
    };
    let position = if trailing { after + 1 } else { insertion };
    let suffix = if trailing { "," } else { "" };
    let property = format!(
        "{separator}\n  {}: {}{suffix}\n",
        serde_json::to_string(path[0])?,
        serde_json::to_string_pretty(&nested)?
    );
    let _ = end;
    Ok(format!(
        "{}{}{}",
        &text[..position],
        property,
        &text[position..]
    ))
}
