//! JavaScript reads of an earlier analysis.
//!
//! The frozen controller accepts a `--history` file when it has `schemaVersion` 1, a digest that
//! matches its own content, and another plan and round than the current one. It then reads the
//! members it needs without checking their types. The first version of the controller wrote
//! analyses without `plateauHash` and `traceAlerts` under the same schema version, so such files
//! are real. The reads here do what JavaScript does with a member that is absent or has another
//! type, including the type errors, and add no check of their own.
use super::js::{self, Json};
use super::value::{self, Outcome};

/// A value that may be `undefined`.
pub type Maybe<'a> = Option<&'a Json>;

/// What `createHash("sha256").update(undefined)` reports: the digest of a missing member.
pub const HASH_OF_UNDEFINED: &str = "The \"data\" argument must be of type string or an instance of Buffer, TypedArray, or DataView. Received undefined";

fn no_object(base: Maybe, expression: &str) -> String {
    let what = if base.is_none() { "undefined" } else { "null" };
    format!("{what} is not an object (evaluating '{expression}')")
}

/// `base.key`. Reading a property of `undefined` or `null` is a type error. A number, string or
/// boolean has none of the properties the controller reads, so the result is `undefined`.
pub fn read<'a>(base: Maybe<'a>, key: &str, expression: &str) -> Outcome<Maybe<'a>> {
    match base {
        None | Some(Json::Null) => Err(no_object(base, expression)),
        Some(value) => Ok(value.get(key)),
    }
}

/// `value.length`: a list and a string have one, any other value gives `undefined`.
pub fn length(value: Maybe, expression: &str) -> Outcome<Option<f64>> {
    match value {
        None | Some(Json::Null) => Err(no_object(value, expression)),
        Some(Json::Array(items)) => Ok(Some(items.len() as f64)),
        Some(Json::String(text)) => Ok(Some(value::units(text) as f64)),
        Some(_) => Ok(None),
    }
}

/// The elements that `value.some`, `value.every` or `value.find` visit. Only a list has these
/// methods; calling one on any other value is a type error.
pub fn elements<'a>(value: Maybe<'a>, expression: &str) -> Outcome<&'a [Json]> {
    match value {
        None | Some(Json::Null) => Err(no_object(value, expression)),
        Some(Json::Array(items)) => Ok(items),
        Some(_) => Err(format!("{expression} is not a function")),
    }
}

/// `container.includes(item)`: membership in a list, a substring search in a string, and a type
/// error for any other value.
pub fn includes(container: Maybe, item: &Json, expression: &str) -> Outcome<bool> {
    match container {
        None | Some(Json::Null) => Err(no_object(container, expression)),
        Some(Json::Array(items)) => Ok(value::includes(items, item)),
        Some(Json::String(text)) => Ok(text.contains(&js::string(item))),
        Some(_) => Err(format!("{expression} is not a function")),
    }
}

/// `left === right`. A list or an object equals only itself; `same_object` says that both sides
/// are one read of the same member.
pub fn strict(left: Maybe, right: Maybe, same_object: bool) -> bool {
    match (left, right) {
        (None, None) => true,
        (Some(Json::Array(_) | Json::Object(_)), Some(_)) => same_object,
        (Some(left), Some(right)) => value::same(left, right),
        _ => false,
    }
}

/// The running value of `sum + round.member`: a number until a string, a list or an object
/// joins it, and text from then on.
pub enum Sum {
    Number(f64),
    Text(String),
}

impl Sum {
    pub fn add(self, member: Maybe) -> Sum {
        match (self, member) {
            (Sum::Number(_), None) => Sum::Number(f64::NAN),
            (Sum::Number(sum), Some(Json::Null)) => Sum::Number(sum),
            (Sum::Number(sum), Some(Json::Bool(flag))) => {
                Sum::Number(sum + f64::from(u8::from(*flag)))
            }
            (Sum::Number(sum), Some(Json::Number(number))) => Sum::Number(sum + number),
            (Sum::Number(sum), Some(other)) => {
                Sum::Text(format!("{}{}", js::number_text(sum), js::string(other)))
            }
            (Sum::Text(text), member) => Sum::Text(text + &js::string_or_undefined(member)),
        }
    }

    /// The value as a comparison with a number sees it.
    pub fn number(&self) -> f64 {
        match self {
            Sum::Number(number) => *number,
            Sum::Text(text) => js::number(Some(&Json::String(text.clone()))),
        }
    }
}
