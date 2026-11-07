//! Retained runtime IO, without an evaluator subprocess or a Node identity.
use std::{
    cell::RefCell,
    path::PathBuf,
    rc::Rc,
    sync::{Arc, Mutex},
};

use base64::{
    Engine as _,
    engine::general_purpose::{STANDARD, STANDARD_NO_PAD, URL_SAFE_NO_PAD},
};
use rquickjs::{Ctx, Function, IntoJs, TypedArray, Value, function::Opt};
use serde_json::{Value as Json, json};

use crate::{JsCallContext, JsError, isolate::throw_bridge_error};

pub(crate) const FILE_LIMIT: usize = 16 * 1024 * 1024;

pub(crate) fn bytes(value: Value<'_>) -> Result<Vec<u8>, JsError> {
    let array = TypedArray::<u8>::from_value(value)
        .map_err(|_| JsError::new("invalid_input", "expected a byte buffer"))?;
    let raw = array
        .as_raw()
        .ok_or_else(|| JsError::new("invalid_input", "expected a byte buffer"))?;
    let source = unsafe { raw.as_ref() };
    if source.len() > FILE_LIMIT {
        return Err(JsError::new(
            "output_limit",
            "binary utility data exceeds 16 MiB",
        ));
    }
    Ok(source.to_vec())
}

pub(crate) fn checked(active: &Mutex<Option<JsCallContext>>) -> Result<JsCallContext, JsError> {
    let control = active
        .lock()
        .expect("cell control")
        .clone()
        .ok_or_else(|| JsError::new("background_work_refused", "no active cell"))?;
    control.check()?;
    Ok(control)
}

pub(crate) fn install<'js>(
    ctx: &Ctx<'js>,
    active: Arc<Mutex<Option<JsCallContext>>>,
) -> rquickjs::Result<()> {
    let cwd = std::env::current_dir().unwrap_or_else(|_| PathBuf::from("/"));
    let env: serde_json::Map<String, Json> = std::env::vars()
        .map(|(key, value)| (key, Json::String(value)))
        .collect();
    let safe: serde_json::Map<String, Json> = ["PATH", "HOME", "LANG", "TMPDIR"]
        .into_iter()
        .filter_map(|key| env.get(key).cloned().map(|value| (key.to_owned(), value)))
        .collect();
    let executable = std::env::current_exe().unwrap_or_default();
    let info = json!({"cwd":cwd,"homeDir":std::env::var("HOME").ok(),"tmpDir":std::env::temp_dir(),
        "env":safe,"processEnv":env,"pid":std::process::id(),"ppid":unsafe { libc::getppid() },
        "execPath":executable,"platform":std::env::consts::OS,"arch":std::env::consts::ARCH,
        "hostname":std::env::var("HOSTNAME").unwrap_or_default()});
    ctx.globals()
        .set("__mcuRuntimeInfo", ctx.json_parse(info.to_string())?)?;
    let cwd = Rc::new(RefCell::new(cwd));
    ctx.globals().set(
        "__mcuUtility",
        Function::new(
            ctx.clone(),
            move |ctx: Ctx<'js>,
                  method: String,
                  arguments: String,
                  input: Opt<Value<'js>>|
                  -> rquickjs::Result<Value<'js>> {
                let result = (|| {
                    let control = checked(&active)?;
                    if arguments.len() > FILE_LIMIT {
                        return Err(JsError::new(
                            "invalid_input",
                            "utility arguments exceed 16 MiB",
                        ));
                    }
                    let args: Vec<Json> = serde_json::from_str(&arguments)
                        .map_err(|_| JsError::new("invalid_input", "invalid utility arguments"))?;
                    if method == "buffer.encode" {
                        let text = args.first().and_then(Json::as_str).unwrap_or_default();
                        let encoding = args.get(1).and_then(Json::as_str).unwrap_or("utf8");
                        return Ok(Reply::Bytes(encode(text, encoding)?));
                    }
                    if method == "buffer.decode" {
                        let data = bytes(
                            input
                                .0
                                .ok_or_else(|| JsError::new("invalid_input", "expected bytes"))?,
                        )?;
                        return Ok(Reply::Json(Json::String(decode(
                            &data,
                            args.first().and_then(Json::as_str).unwrap_or("utf8"),
                        )?)));
                    }
                    if method.starts_with("url.") {
                        return url(&method, &args).map(Reply::Json);
                    }
                    let result = crate::utility_fs::dispatch(
                        &method,
                        &args,
                        input.0,
                        &mut cwd.borrow_mut(),
                        &control,
                    )?;
                    control.check()?;
                    Ok(result)
                })()
                .map_err(|error| throw_bridge_error(&ctx, &error))?;
                match result {
                    Reply::Bytes(data) => TypedArray::<u8>::new(ctx.clone(), data)?.into_js(&ctx),
                    Reply::Json(data) => ctx.json_parse(data.to_string()),
                }
            },
        )?,
    )?;
    Ok(())
}

pub(crate) enum Reply {
    Bytes(Vec<u8>),
    Json(Json),
}

fn url(method: &str, args: &[Json]) -> Result<Json, JsError> {
    let text = args.first().and_then(Json::as_str).unwrap_or_default();
    let invalid = || JsError::new("ERR_INVALID_URL", "invalid URL");
    if method == "url.fromPath" {
        return ::url::Url::from_file_path(text)
            .map(|value| json!(value.as_str()))
            .map_err(|_| invalid());
    }
    if method == "url.searchParse" {
        return Ok(json!(
            ::url::form_urlencoded::parse(text.as_bytes()).collect::<Vec<_>>()
        ));
    }
    if method == "url.searchEncode" {
        let mut serializer = ::url::form_urlencoded::Serializer::new(String::new());
        for pair in args.first().and_then(Json::as_array).ok_or_else(invalid)? {
            let pair = pair.as_array().ok_or_else(invalid)?;
            serializer.append_pair(
                pair.first().and_then(Json::as_str).unwrap_or_default(),
                pair.get(1).and_then(Json::as_str).unwrap_or_default(),
            );
        }
        return Ok(json!(serializer.finish()));
    }
    let base = args
        .get(1)
        .and_then(Json::as_str)
        .map(::url::Url::parse)
        .transpose()
        .map_err(|_| invalid())?;
    let parsed = match base {
        Some(base) => base.join(text),
        None => ::url::Url::parse(text),
    }
    .map_err(|_| invalid())?;
    if method == "url.toPath" {
        return parsed
            .to_file_path()
            .map(|path| json!(path))
            .map_err(|_| invalid());
    }
    Ok(
        json!({"href":parsed.as_str(),"origin":parsed.origin().ascii_serialization(),"protocol":format!("{}:",parsed.scheme()),
        "username":parsed.username(),"password":parsed.password().unwrap_or_default(),"hostname":parsed.host_str().unwrap_or_default(),
        "host":parsed.host_str().map(|host| parsed.port().map(|port|format!("{host}:{port}")).unwrap_or_else(||host.to_owned())).unwrap_or_default(),
        "port":parsed.port().map(|port|port.to_string()).unwrap_or_default(),"pathname":parsed.path(),
        "search":parsed.query().map(|value|format!("?{value}")).unwrap_or_default(),"hash":parsed.fragment().map(|value|format!("#{value}")).unwrap_or_default()}),
    )
}

fn encode(text: &str, encoding: &str) -> Result<Vec<u8>, JsError> {
    Ok(
        match encoding.to_ascii_lowercase().replace('-', "").as_str() {
            "utf8" => text.as_bytes().to_vec(),
            "utf16le" | "ucs2" => text.encode_utf16().flat_map(u16::to_le_bytes).collect(),
            "latin1" | "binary" | "ascii" => text.encode_utf16().map(|value| value as u8).collect(),
            "base64" | "base64url" => {
                let source: String = text
                    .chars()
                    .filter(|ch| ch.is_ascii_alphanumeric() || matches!(ch, '+' | '/' | '-' | '_'))
                    .map(|ch| match ch {
                        '-' => '+',
                        '_' => '/',
                        other => other,
                    })
                    .collect();
                let mut source = source.into_bytes();
                if source.len() % 4 == 1 {
                    source.pop();
                }
                STANDARD_NO_PAD
                    .decode(source)
                    .map_err(|_| JsError::new("invalid_input", "invalid base64 data"))?
            }
            "hex" => text
                .as_bytes()
                .as_chunks::<2>()
                .0
                .iter()
                .map_while(|pair| {
                    Some(
                        (pair[0] as char).to_digit(16)? as u8 * 16
                            + (pair[1] as char).to_digit(16)? as u8,
                    )
                })
                .collect(),
            _ => return Err(JsError::new("invalid_input", "unknown buffer encoding")),
        },
    )
}

fn decode(data: &[u8], encoding: &str) -> Result<String, JsError> {
    Ok(
        match encoding.to_ascii_lowercase().replace('-', "").as_str() {
            "utf8" => String::from_utf8_lossy(data).into_owned(),
            "utf16le" | "ucs2" => String::from_utf16_lossy(
                &data
                    .as_chunks::<2>()
                    .0
                    .iter()
                    .map(|pair| u16::from_le_bytes([pair[0], pair[1]]))
                    .collect::<Vec<_>>(),
            ),
            "latin1" | "binary" => data.iter().map(|byte| char::from(*byte)).collect(),
            "ascii" => data.iter().map(|byte| char::from(byte & 0x7f)).collect(),
            "hex" => data.iter().map(|byte| format!("{byte:02x}")).collect(),
            "base64" => STANDARD.encode(data),
            "base64url" => URL_SAFE_NO_PAD.encode(data),
            _ => return Err(JsError::new("invalid_input", "unknown buffer encoding")),
        },
    )
}
