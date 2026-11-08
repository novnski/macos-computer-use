//! Source checks are a first boundary. The helper independently constrains every outgoing event.
use super::*;
#[derive(Clone, PartialEq)]
enum Kind {
    Word,
    String,
    Number,
    Symbol,
    Regex,
    Template,
}
struct Token {
    kind: Kind,
    text: String,
    offset: usize,
}
fn refuse(
    code: &str,
    message: &str,
    source: &str,
    offset: usize,
    app: &Value,
    construct: &str,
) -> EngineError {
    let before = &source[..offset.min(source.len())];
    EngineError::Structured {
        code: code.into(),
        message: message.into(),
        details: json!({"outcome":"none","app":app,"construct":construct.chars().take(200).collect::<String>(),"line":before.lines().count().max(1),"column":before.rsplit('\n').next().unwrap_or_default().chars().count()+1}),
    }
}
fn denied(source: &str, offset: usize, app: &Value, construct: &str) -> EngineError {
    refuse(
        "script_construct_refused",
        "This construct is unavailable in constrained app scripts. Nothing ran.",
        source,
        offset,
        app,
        construct,
    )
}
pub(super) fn check(
    language: &str,
    source: &str,
    names: &[String],
    app: &Value,
) -> Result<(), EngineError> {
    let tokens = lex(source, language == "javascript", app)?;
    let matches = |literal: &str, by_id: bool| {
        if by_id {
            app["bundleId"]
                .as_str()
                .is_some_and(|id| id.eq_ignore_ascii_case(literal))
        } else {
            names
                .iter()
                .any(|name| name.to_lowercase() == literal.to_lowercase())
        }
    };
    if language == "javascript" {
        javascript(source, &tokens, app, |literal| {
            matches(literal, false) || matches(literal, true)
        })
    } else {
        applescript(source, &tokens, app, matches)
    }
}
fn lex(source: &str, js: bool, app: &Value) -> Result<Vec<Token>, EngineError> {
    let chars = source.char_indices().collect::<Vec<_>>();
    let mut i = 0;
    let mut tokens: Vec<Token> = Vec::new();
    let at = |i: usize| chars.get(i).map(|(_, c)| *c).unwrap_or('\0');
    while i < chars.len() {
        let (offset, c) = chars[i];
        let next = at(i + 1);
        if c.is_whitespace() || (!js && c == '¬') {
            i += 1;
            continue;
        }
        if (js && c == '/' && next == '/') || (!js && ((c == '-' && next == '-') || c == '#')) {
            while i < chars.len() && at(i) != '\n' {
                i += 1;
            }
            continue;
        }
        if (js && c == '/' && next == '*') || (!js && c == '(' && next == '*') {
            let mut depth = 1;
            i += 2;
            while i < chars.len() && depth > 0 {
                if !js && at(i) == '(' && at(i + 1) == '*' {
                    depth += 1;
                    i += 2;
                } else if at(i) == '*' && at(i + 1) == if js { '/' } else { ')' } {
                    depth -= 1;
                    i += 2;
                } else {
                    i += 1;
                }
            }
            continue;
        }
        if c == '"' || (js && (c == '\'' || c == '`')) {
            let quote = c;
            let mut value = String::new();
            i += 1;
            while i < chars.len() && at(i) != quote {
                if js && quote == '`' && at(i) == '$' && at(i + 1) == '{' {
                    return Err(denied(source, chars[i].0, app, "template substitutions"));
                }
                if at(i) == '\\' && i + 1 < chars.len() {
                    i += 1;
                    let escape = at(i);
                    if js && (escape == 'u' || escape == 'x') {
                        let mut digits = String::new();
                        i += 1;
                        if escape == 'u' && at(i) == '{' {
                            i += 1;
                            while i < chars.len() && at(i) != '}' {
                                digits.push(at(i));
                                i += 1;
                            }
                            i += usize::from(i < chars.len());
                        } else {
                            let width = if escape == 'u' { 4 } else { 2 };
                            for _ in 0..width {
                                if i >= chars.len() {
                                    break;
                                }
                                digits.push(at(i));
                                i += 1;
                            }
                        }
                        if let Some(c) = u32::from_str_radix(&digits, 16)
                            .ok()
                            .and_then(char::from_u32)
                        {
                            value.push(c);
                        }
                    } else {
                        value.push(match escape {
                            'n' => '\n',
                            'r' => '\r',
                            't' => '\t',
                            other => other,
                        });
                        i += 1;
                    }
                } else {
                    value.push(at(i));
                    i += 1;
                }
            }
            i += usize::from(i < chars.len());
            tokens.push(Token {
                kind: if quote == '`' {
                    Kind::Template
                } else {
                    Kind::String
                },
                text: value,
                offset,
            });
            continue;
        }
        if js && c == '\\' {
            return Err(denied(source, offset, app, "escapes outside strings"));
        }
        if !js && c == '|' {
            i += 1;
            while i < chars.len() && at(i) != '|' {
                i += 1;
            }
            i += usize::from(i < chars.len());
            tokens.push(Token {
                kind: Kind::Word,
                text: "quoted_identifier".into(),
                offset,
            });
            continue;
        }
        if c == '_' || c == '$' || c.is_alphabetic() {
            let mut word = String::new();
            while i < chars.len() && (at(i) == '_' || at(i) == '$' || at(i).is_alphanumeric()) {
                word.push(at(i));
                i += 1;
            }
            tokens.push(Token {
                kind: Kind::Word,
                text: if js { word } else { word.to_lowercase() },
                offset,
            });
            continue;
        }
        if c.is_ascii_digit() || (js && c == '.' && next.is_ascii_digit()) {
            let mut value = String::new();
            while i < chars.len() && (at(i).is_alphanumeric() || at(i) == '.' || at(i) == '_') {
                value.push(at(i));
                i += 1;
            }
            tokens.push(Token {
                kind: Kind::Number,
                text: value,
                offset,
            });
            continue;
        }
        if js
            && c == '/'
            && tokens.last().is_none_or(|last| match last.kind {
                Kind::Word => KEYWORDS.contains(&last.text.as_str()),
                Kind::Symbol => ![")", "]", "}"].contains(&last.text.as_str()),
                _ => false,
            })
        {
            i += 1;
            let mut class = false;
            while i < chars.len() && at(i) != '\n' {
                if at(i) == '\\' {
                    i = (i + 2).min(chars.len());
                    continue;
                }
                if at(i) == '[' {
                    class = true;
                } else if at(i) == ']' {
                    class = false;
                } else if at(i) == '/' && !class {
                    break;
                }
                i += 1;
            }
            i += usize::from(i < chars.len());
            while i < chars.len() && at(i).is_alphabetic() {
                i += 1;
            }
            tokens.push(Token {
                kind: Kind::Regex,
                text: String::new(),
                offset,
            });
            continue;
        }
        let symbol = if js && c == '?' && next == '.' {
            i += 2;
            "?.".into()
        } else {
            i += 1;
            c.to_string()
        };
        tokens.push(Token {
            kind: Kind::Symbol,
            text: symbol,
            offset,
        });
    }
    Ok(tokens)
}
const KEYWORDS: &[&str] = &[
    "return",
    "typeof",
    "in",
    "of",
    "new",
    "delete",
    "void",
    "throw",
    "case",
    "do",
    "else",
    "yield",
    "await",
    "instanceof",
];
const JS_DENIED: &[&str] = &[
    "ObjC",
    "$",
    "Library",
    "Ref",
    "__private__",
    "Automation",
    "eval",
    "Function",
    "globalThis",
    "this",
    "constructor",
    "prototype",
    "__proto__",
    "Reflect",
    "Proxy",
    "getPrototypeOf",
    "setPrototypeOf",
    "getOwnPropertyDescriptor",
    "getOwnPropertyDescriptors",
    "defineProperty",
    "defineProperties",
    "__defineGetter__",
    "__defineSetter__",
    "__lookupGetter__",
    "__lookupSetter__",
    "currentApplication",
    "doShellScript",
    "runScript",
    "loadScript",
    "storeScript",
    "import",
    "require",
    "with",
    "WebAssembly",
    "ShadowRealm",
];
fn javascript(
    source: &str,
    tokens: &[Token],
    app: &Value,
    matches: impl Fn(&str) -> bool,
) -> Result<(), EngineError> {
    if let Some(token) = tokens
        .iter()
        .find(|t| t.kind == Kind::Word && JS_DENIED.contains(&t.text.as_str()))
    {
        return Err(denied(source, token.offset, app, &token.text));
    }
    let mut brackets = Vec::new();
    for (i, token) in tokens.iter().enumerate() {
        let previous = i.checked_sub(1).and_then(|i| tokens.get(i));
        if token.kind == Kind::Word && token.text == "Application" {
            let call = tokens
                .get(i + 1..i + 4)
                .filter(|t| t[0].text == "(" && t[1].kind == Kind::String && t[2].text == ")");
            if call.is_none_or(|call| !matches(&call[1].text)) {
                return Err(refuse(
                    "script_target_refused",
                    "Application must have one string literal naming this run's app. Nothing ran.",
                    source,
                    token.offset,
                    app,
                    "Application",
                ));
            }
        }
        if [Kind::String, Kind::Template].contains(&token.kind)
            && previous.is_some_and(|t| t.text == "[")
            && JS_DENIED.contains(&token.text.as_str())
        {
            return Err(denied(source, token.offset, app, &token.text));
        }
        if token.kind == Kind::Symbol {
            match token.text.as_str() {
                "(" | "{" => brackets.push(token.text.as_str()),
                ")" | "}" | "]" => {
                    brackets.pop();
                }
                "[" => {
                    let member = previous.is_some_and(|previous| match previous.kind {
                        Kind::Word => !KEYWORDS.contains(&previous.text.as_str()),
                        Kind::Number | Kind::String | Kind::Template => true,
                        Kind::Symbol => [")", "]", "?."].contains(&previous.text.as_str()),
                        Kind::Regex => false,
                    });
                    if member {
                        if tokens.get(i + 1..i + 3).is_none_or(|t| {
                            ![Kind::Number, Kind::String].contains(&t[0].kind) || t[1].text != "]"
                        }) {
                            return Err(denied(
                                source,
                                token.offset,
                                app,
                                "computed member access other than [number] or [literal string]",
                            ));
                        }
                    } else if brackets.last() == Some(&"{")
                        && previous.is_some_and(|p| ["{", ","].contains(&p.text.as_str()))
                    {
                        return Err(denied(source, token.offset, app, "computed property keys"));
                    }
                    brackets.push("[");
                }
                _ => {}
            }
        }
    }
    Ok(())
}
fn applescript(
    source: &str,
    tokens: &[Token],
    app: &Value,
    matches: impl Fn(&str, bool) -> bool,
) -> Result<(), EngineError> {
    let classes = ["file", "files", "process", "processes"];
    for (i, t) in tokens.iter().enumerate() {
        if t.kind == Kind::String {
            continue;
        }
        let word = |n: usize| {
            tokens
                .get(i + n)
                .filter(|t| t.kind != Kind::String)
                .map(|t| t.text.as_str())
                .unwrap_or("")
        };
        let construct = if ["«", "»"].contains(&t.text.as_str()) {
            Some("raw event/class codes")
        } else if t.text == "use" && ["framework", "script"].contains(&word(1)) {
            Some("AppleScriptObjC or script libraries")
        } else if t.text == "current" && word(1) == "application" {
            Some("current application")
        } else if ["run", "load", "store"].contains(&t.text.as_str()) && word(1) == "script" {
            Some("run/load/store script")
        } else if t.text == "do" && word(1) == "shell" && word(2) == "script" {
            Some("do shell script")
        } else {
            None
        };
        if let Some(construct) = construct {
            return Err(denied(source, t.offset, app, construct));
        }
        // A class word declared as a name can turn an apparent object specifier into a target.
        if [
            "set", "copy", "property", "global", "local", "repeat", "on", "to",
        ]
        .contains(&t.text.as_str())
        {
            let tail = &tokens[i + 1..];
            let newline = source[t.offset..]
                .find(['\n', '\r'])
                .map_or(source.len(), |end| t.offset + end);
            let declaration = tail
                .iter()
                .take_while(|token| token.offset < newline)
                .take(40)
                .collect::<Vec<_>>();
            // A class word is a declared name only as a whole name or list item (`set file to`,
            // `set {a, file} to`, `copy x to {process}`), not inside a record label such as
            // `file type:` in `set {file type:t} to …`.
            let named = |j: usize| {
                declaration.get(j).is_some_and(|token| {
                    token.kind == Kind::Word && classes.contains(&token.text.as_str())
                }) && (j == 0 || ["my", "{", ",", "to"].contains(&declaration[j - 1].text.as_str()))
                    && declaration
                        .get(j + 1)
                        .is_none_or(|next| ["to", ",", "}"].contains(&next.text.as_str()))
            };
            let hit = match t.text.as_str() {
                "set" => (0..declaration.len())
                    .take_while(|&j| declaration[j].text != "to")
                    .any(named),
                "copy" => (0..declaration.len())
                    .skip_while(|&j| declaration[j].text != "to")
                    .skip(1)
                    .any(named),
                "property" => declaration
                    .first()
                    .is_some_and(|token| classes.contains(&token.text.as_str())),
                "repeat" => {
                    declaration
                        .first()
                        .is_some_and(|token| token.text == "with")
                        && declaration
                            .get(1)
                            .is_some_and(|token| classes.contains(&token.text.as_str()))
                }
                "global" | "local" => declaration.iter().any(|token| {
                    token.kind == Kind::Word && classes.contains(&token.text.as_str())
                }),
                "on" | "to" => declaration
                    .iter()
                    .skip_while(|token| token.text != "(")
                    .any(|token| {
                        token.kind == Kind::Word && classes.contains(&token.text.as_str())
                    }),
                _ => false,
            };
            if hit {
                return Err(denied(
                    source,
                    t.offset,
                    app,
                    "file/files/process/processes as a variable, property or parameter",
                ));
            }
        }
    }
    for (i, t) in tokens
        .iter()
        .enumerate()
        .filter(|(_, t)| t.kind == Kind::Word && ["application", "app"].contains(&t.text.as_str()))
    {
        let next = tokens.get(i + 1);
        let prev = i
            .checked_sub(1)
            .and_then(|i| tokens.get(i))
            .map(|t| t.text.as_str());
        let terms = i >= 3
            && tokens[i - 3].text == "using"
            && tokens[i - 2].text == "terms"
            && tokens[i - 1].text == "from";
        if let Some(next) = next.filter(|next| next.kind == Kind::Word) {
            let after = tokens.get(i + 2);
            let class = ["support", "responses"].contains(&next.text.as_str())
                || (classes.contains(&next.text.as_str())
                    && (after.is_some_and(|after| {
                        after.kind == Kind::String
                            || after.kind == Kind::Number
                            || after.text == "id"
                    }) || prev.is_some_and(|p| {
                        [
                            "every", "count", "first", "last", "some", "middle", "each", "exists",
                        ]
                        .contains(&p)
                    })));
            if class && prev != Some("tell") && !terms {
                continue;
            }
        }
        let by_id = next.is_some_and(|t| t.text == "id" && t.kind == Kind::Word);
        let literal = tokens
            .get(i + 1 + usize::from(by_id))
            .filter(|t| t.kind == Kind::String);
        if literal.is_none_or(|literal| !matches(&literal.text, by_id)) {
            return Err(refuse(
                "script_target_refused",
                "Every application reference must be a string literal naming this run's app. Nothing ran.",
                source,
                t.offset,
                app,
                "application reference",
            ));
        }
    }
    Ok(())
}
