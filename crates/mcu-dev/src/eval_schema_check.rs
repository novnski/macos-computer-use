//! The JSON Schema subset the eval adapter checks each mapped tool call against, in one batch.
//! It replaces `validate` from eval/lib/adapter-schema.ts (c65e63ee), message for message.
//!
//! Request `{"checksJson": "<JSON text of [{\"schema\", \"value\", \"path\"?}, ...]>"}`, answer
//! `{"results": [[message, ...], ...]}` in the same order. The checks travel as text and are read
//! into an order-keeping JSON type (json.rs), because `Object.entries` order decides the order of
//! property messages and a plain `serde_json::Value` may sort keys. Kept JavaScript facts: string
//! length in UTF-16 code units, `Number.isInteger`, strict equality (objects and arrays never
//! equal), `in` seeing `Object.prototype`, `JSON.stringify` and Number to string. Where the script
//! throws, or would read a keyword of an unusual shape leniently, the whole batch is an error. A
//! `pattern` is accepted only in a subset with the same meaning in both engines (pattern.rs).
mod json;
mod pattern;

use anyhow::{Context, Result, bail};
use indexmap::IndexMap;
use json::{J, entries, joined, js_number, length, stringify, to_string};
use regex::Regex;
use serde_json::{Value, json};
use std::collections::HashMap;
use std::fmt;

/// What `key in object` also finds on any object: the names `Object.prototype` holds.
const PROTOTYPE: [&str; 12] = [
    "constructor",
    "__defineGetter__",
    "__defineSetter__",
    "hasOwnProperty",
    "__lookupGetter__",
    "__lookupSetter__",
    "isPrototypeOf",
    "propertyIsEnumerable",
    "toString",
    "valueOf",
    "toLocaleString",
    "__proto__",
];

/// The answer the caller gave for `new RegExp(pattern).test(text)`.
enum Answer {
    Matched(bool),
    Throws,
}
/// Compiled patterns (None: outside the native subset) and the caller's answers for those.
struct Ctx {
    patterns: HashMap<String, Option<Regex>>,
    answers: HashMap<(String, String), Answer>,
}
/// A pattern outside the native subset met with no answer yet: `RegExp(.0).test(.1)`.
#[derive(Debug)]
struct Need(String, String);
/// The caller reported that `new RegExp(.0)` throws, so the script threw here.
#[derive(Debug)]
struct RegexThrows(String);
impl fmt::Display for Need {
    fn fmt(&self, f: &mut fmt::Formatter) -> fmt::Result {
        write!(f, "needs RegExp({:?}).test", self.0)
    }
}
impl fmt::Display for RegexThrows {
    fn fmt(&self, f: &mut fmt::Formatter) -> fmt::Result {
        write!(f, "RegExp({:?}) throws", self.0)
    }
}
impl std::error::Error for Need {}
impl std::error::Error for RegexThrows {}

/// Answers `{"results"}`; or `{"needs": [[pattern, text], ...]}`, the `RegExp(pattern).test(text)`
/// values the caller must send back in `answersJson` as `[[pattern, text, true|false|"throws"]]`;
/// or `{"throws": {"pattern"}}` when the first check that stops is the script's RegExp throw.
/// Checks stop in script order: a later check's throw never comes before an earlier one's need.
pub(super) fn run(input: Value) -> Result<Value> {
    let text = input.get("checksJson").and_then(Value::as_str).context(
        "eval-schema-check needs {\"checksJson\": JSON text of [{\"schema\", \"value\"}, ...]}",
    )?;
    json::set_encoded(match input.get("encoding") {
        None => false,
        Some(Value::String(name)) if name == "lone-halves-v1" => true,
        Some(other) => bail!("unknown encoding {other}"),
    });
    let checks: Vec<J> = serde_json::from_str(text).context("checksJson is not a JSON array")?;
    let mut ctx = Ctx {
        patterns: HashMap::new(),
        answers: HashMap::new(),
    };
    if let Some(answers) = input.get("answersJson").and_then(Value::as_str) {
        let list: Vec<(String, String, Value)> =
            serde_json::from_str(answers).context("answersJson")?;
        for (pattern, text, answer) in list {
            let answer = match answer {
                Value::Bool(matched) => Answer::Matched(matched),
                Value::String(s) if s == "throws" => Answer::Throws,
                _ => bail!("an answer must be true, false or \"throws\""),
            };
            ctx.answers.insert((pattern, text), answer);
        }
    }
    let mut results = Vec::with_capacity(checks.len());
    let mut needs: Vec<(String, String)> = Vec::new();
    let mut stopped = None;
    for (index, check) in checks.iter().enumerate() {
        match one(index, check, &mut ctx) {
            Ok(errors) => results.push(errors),
            Err(error) => {
                if let Some(Need(pattern, text)) = error.downcast_ref::<Need>() {
                    if !needs.iter().any(|(p, t)| p == pattern && t == text) {
                        needs.push((pattern.clone(), text.clone()));
                    }
                    stopped.get_or_insert(None);
                } else if stopped.is_none() {
                    stopped = Some(Some(error));
                }
            }
        }
    }
    match stopped {
        None => Ok(json!({ "results": results })),
        Some(None) => Ok(json!({ "needs": needs })),
        Some(Some(error)) => match error.downcast_ref::<RegexThrows>() {
            Some(RegexThrows(pattern)) => Ok(json!({ "throws": { "pattern": pattern } })),
            None => Err(error),
        },
    }
}

fn one(index: usize, check: &J, ctx: &mut Ctx) -> Result<Vec<String>> {
    {
        let schema = check
            .get("schema")
            .with_context(|| format!("check {index} has no schema"))?;
        let value = check
            .get("value")
            .with_context(|| format!("check {index} has no value"))?;
        let path = match check.get("path") {
            None => "$",
            Some(J::Str(path)) => path,
            Some(_) => bail!("check {index}: path must be a string"),
        };
        let mut errors = Vec::new();
        validate(schema, value, path, ctx, &mut errors)
            .with_context(|| format!("check {index}"))?;
        Ok(errors)
    }
}

/// The keywords a schema node offers: an object's own members. An array has none. Anything
/// else makes the script throw at `"const" in schema` (or earlier, for null).
fn keywords<'a>(schema: &'a J, path: &str) -> Result<Option<&'a IndexMap<String, J>>> {
    match schema {
        J::Obj(map) => Ok(Some(map)),
        J::Arr(_) => Ok(None),
        other => bail!(
            "{path}: the schema is {}, which the script cannot read",
            kind(other)
        ),
    }
}

fn validate(
    schema: &J,
    value: &J,
    path: &str,
    ctx: &mut Ctx,
    errors: &mut Vec<String>,
) -> Result<()> {
    let Some(s) = keywords(schema, path)? else {
        return Ok(());
    };
    let passes = |option: &J, ctx: &mut Ctx| -> Result<bool> {
        let mut found = Vec::new();
        validate(option, value, path, ctx, &mut found)?;
        Ok(found.is_empty())
    };
    if let Some(J::Arr(options)) = s.get("anyOf") {
        let mut ok = false;
        for option in options {
            if passes(option, ctx)? {
                ok = true;
                break;
            }
        }
        if !ok {
            errors.push(format!("{path}: matches no anyOf option"));
        }
    }
    if let Some(J::Arr(options)) = s.get("oneOf") {
        let mut matches = 0;
        for option in options {
            matches += usize::from(passes(option, ctx)?);
        }
        if matches != 1 {
            errors.push(format!("{path}: matches {matches} oneOf options"));
        }
    }
    if let Some(J::Arr(options)) = s.get("allOf") {
        for option in options {
            validate(option, value, path, ctx, errors)?;
        }
    }
    if let Some(constant) = s.get("const")
        && !strictly_equal(value, constant)
    {
        errors.push(format!("{path}: expected {}", stringify(constant)));
    }
    if let Some(J::Arr(allowed)) = s.get("enum")
        && !allowed.iter().any(|item| strictly_equal(value, item))
    {
        errors.push(format!("{path}: {} not in enum", stringify(value)));
    }
    let types: Vec<&J> = match s.get("type") {
        Some(J::Arr(list)) => list.iter().collect(),
        Some(single) if truthy(single) => vec![single],
        _ => Vec::new(),
    };
    if !types.is_empty() {
        let actual = actual(value);
        let ok = types.iter().any(|t| {
            t.text() == Some(actual) || (t.text() == Some("number") && actual == "integer")
        });
        if !ok {
            let names: Vec<String> = types.iter().map(|t| joined(t)).collect();
            errors.push(format!(
                "{path}: expected {}, got {actual}",
                names.join("|")
            ));
            return Ok(());
        }
    }
    let bound = |name: &str| s.get(name).and_then(J::num);
    if let J::Num(n) = value {
        let n = *n;
        if let Some(minimum) = bound("minimum")
            && n < minimum
        {
            errors.push(format!("{path}: below minimum {}", js_number(minimum)));
        }
        if let Some(maximum) = bound("maximum")
            && n > maximum
        {
            errors.push(format!("{path}: above maximum {}", js_number(maximum)));
        }
        if let Some(floor) = bound("exclusiveMinimum")
            && n <= floor
        {
            errors.push(format!("{path}: not above {}", js_number(floor)));
        }
        if let Some(ceiling) = bound("exclusiveMaximum")
            && n >= ceiling
        {
            errors.push(format!("{path}: not below {}", js_number(ceiling)));
        }
    }
    if let J::Str(text) = value {
        let length = length(text) as f64;
        if let Some(min) = bound("minLength")
            && length < min
        {
            errors.push(format!("{path}: shorter than {}", js_number(min)));
        }
        if let Some(max) = bound("maxLength")
            && length > max
        {
            errors.push(format!("{path}: longer than {}", js_number(max)));
        }
        if let Some(J::Str(source)) = s.get("pattern") {
            if !ctx.patterns.contains_key(source) {
                let compiled = pattern::compile(source).ok();
                ctx.patterns.insert(source.clone(), compiled);
            }
            let matched = match &ctx.patterns[source] {
                Some(regex) => regex.is_match(text),
                // Outside the native subset: the caller's RegExp answers, or the script threw.
                None => match ctx.answers.get(&(source.clone(), text.clone())) {
                    Some(Answer::Matched(matched)) => *matched,
                    Some(Answer::Throws) => bail!(RegexThrows(source.clone())),
                    None => bail!(Need(source.clone(), text.clone())),
                },
            };
            if !matched {
                errors.push(format!("{path}: does not match {source}"));
            }
        }
        if s.get("format").and_then(J::text) == Some("uuid") && !pattern::uuid(text) {
            errors.push(format!("{path}: not a uuid"));
        }
    }
    if let J::Arr(items) = value {
        let count = items.len() as f64;
        if let Some(min) = bound("minItems")
            && count < min
        {
            errors.push(format!("{path}: fewer than {} items", js_number(min)));
        }
        if let Some(max) = bound("maxItems")
            && count > max
        {
            errors.push(format!("{path}: more than {} items", js_number(max)));
        }
        if let Some(item_schema @ (J::Obj(_) | J::Arr(_))) = s.get("items") {
            for (index, item) in items.iter().enumerate() {
                let at = format!("{path}[{index}]");
                validate(item_schema, item, &at, ctx, errors)?;
            }
        }
    }
    if let J::Obj(object) = value {
        let properties = match s.get("properties") {
            None | Some(J::Null) => None,
            Some(J::Obj(map)) => Some(map),
            Some(other) => bail!(
                "{path}: properties is {}, which this check does not read",
                kind(other)
            ),
        };
        for key in required(s.get("required"), path)? {
            if !object.contains_key(&key) && !PROTOTYPE.contains(&key.as_str()) {
                errors.push(format!("{path}.{key}: required"));
            }
        }
        for (key, item) in entries(object) {
            match properties.and_then(|map| map.get(key)) {
                Some(own) if truthy(own) => {
                    validate(own, item, &format!("{path}.{key}"), ctx, errors)?;
                }
                // Not an own member: on a plain object Object.prototype answers for its names,
                // __proto__ included (it gives Object.prototype itself); none constrains anything.
                None if PROTOTYPE.contains(&key) => {}
                _ => {
                    if matches!(s.get("additionalProperties"), Some(J::Bool(false))) {
                        errors.push(format!("{path}.{key}: not allowed"));
                    }
                }
            }
        }
    }
    Ok(())
}

/// `for (const key of schema.required ?? [])`, each key as `in` converts it to a string.
fn required(list: Option<&J>, path: &str) -> Result<Vec<String>> {
    match list {
        None | Some(J::Null) => Ok(Vec::new()),
        Some(J::Arr(keys)) => Ok(keys.iter().map(to_string).collect()),
        // for...of yields code points; a lone half or an escaped character stays one key.
        Some(J::Str(text)) => Ok(json::units(text)
            .into_iter()
            .map(|unit| match unit {
                Ok(c)
                    if json::encoded()
                        && (c == json::ESCAPE
                            || (json::LONE..json::LONE + 0x800).contains(&(c as u32))) =>
                {
                    format!("{}{c}", json::ESCAPE)
                }
                Ok(c) => c.to_string(),
                Err(half) => char::from_u32(json::LONE + u32::from(half) - 0xD800)
                    .map(String::from)
                    .unwrap_or_default(),
            })
            .collect()),
        Some(other) => bail!(
            "{path}: required is {}, which the script cannot iterate",
            kind(other)
        ),
    }
}

/// `===` and `Array.prototype.includes` for parsed JSON: objects and arrays are never equal.
fn strictly_equal(a: &J, b: &J) -> bool {
    match (a, b) {
        (J::Null, J::Null) => true,
        (J::Bool(x), J::Bool(y)) => x == y,
        (J::Num(x), J::Num(y)) => x == y,
        (J::Str(x), J::Str(y)) => x == y,
        _ => false,
    }
}

fn truthy(v: &J) -> bool {
    match v {
        J::Null => false,
        J::Bool(b) => *b,
        J::Num(n) => *n != 0.0 && !n.is_nan(),
        J::Str(s) => !s.is_empty(),
        J::Arr(_) | J::Obj(_) => true,
    }
}

fn actual(v: &J) -> &'static str {
    match v {
        J::Null => "null",
        J::Arr(_) => "array",
        J::Num(n) if n.is_finite() && n.fract() == 0.0 => "integer",
        J::Num(_) => "number",
        J::Str(_) => "string",
        J::Bool(_) => "boolean",
        J::Obj(_) => "object",
    }
}

fn kind(v: &J) -> &'static str {
    match v {
        J::Null => "null",
        J::Bool(_) => "a boolean",
        J::Num(_) => "a number",
        J::Str(_) => "a string",
        J::Arr(_) => "an array",
        J::Obj(_) => "an object",
    }
}
