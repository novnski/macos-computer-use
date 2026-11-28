//! Passive raw control requests precede session/resource construction.
use super::{
    production_errors::{PublicError, PublicResult},
    runtime_session::SessionFactory,
};
use serde_json::{Value, json};
use std::{
    sync::Arc,
    time::{Duration, Instant},
};
use tokio::io::{
    AsyncBufRead, AsyncBufReadExt, AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt, BufReader,
};
use tokio_util::sync::CancellationToken;

pub(super) type Output = Arc<tokio::sync::Mutex<Box<dyn AsyncWrite + Unpin + Send>>>;
const MAX_LINE: usize = 24 * 1024 * 1024;
/// Only clipboard requests may use the 24 MiB line; every other method keeps the 1 MB line
/// limit (docs/features/permissions.md, clipboard identity item 3).
const MAX_OTHER_LINE: usize = 1_000_000;

pub(super) fn line_limit(method: &str, bytes: &[u8]) -> PublicResult<()> {
    let length = bytes.strip_suffix(b"\n").unwrap_or(bytes).len();
    if length > MAX_OTHER_LINE && method != "clipboard" {
        return Err(PublicError {
            code: "invalid_request".into(),
            message: "Expected one JSON object under 1 MB; only clipboard requests may be larger. Nothing was sent.".into(),
            details: json!({"delivery":"not_delivered"}),
        });
    }
    Ok(())
}

pub(super) async fn line<R: AsyncBufRead + Unpin>(
    reader: &mut R,
) -> std::io::Result<Option<Vec<u8>>> {
    let mut line = Vec::new();
    loop {
        let available = reader.fill_buf().await?;
        if available.is_empty() {
            return if line.is_empty() {
                Ok(None)
            } else {
                Err(std::io::Error::new(
                    std::io::ErrorKind::UnexpectedEof,
                    "incomplete worker JSON line",
                ))
            };
        }
        let end = available.iter().position(|byte| *byte == b'\n');
        let count = end.map_or(available.len(), |end| end + 1);
        if line.len() + count > MAX_LINE {
            return Err(std::io::Error::new(
                std::io::ErrorKind::InvalidData,
                "worker request exceeds 24 MiB",
            ));
        }
        line.extend_from_slice(&available[..count]);
        reader.consume(count);
        if end.is_some() {
            return Ok(Some(line));
        }
    }
}

pub(super) async fn write(output: &Output, value: Value) -> Result<(), String> {
    let mut bytes = serde_json::to_vec(&value).map_err(|error| error.to_string())?;
    bytes.push(b'\n');
    tokio::time::timeout(Duration::from_secs(10), async {
        let mut output = output.lock().await;
        output
            .write_all(&bytes)
            .await
            .map_err(|error| error.to_string())?;
        output.flush().await.map_err(|error| error.to_string())
    })
    .await
    .map_err(|_| "worker output timed out".to_owned())?
}
pub(super) fn envelope(mut input: Value) -> PublicResult<(Value, String, Value)> {
    let object = input
        .as_object_mut()
        .ok_or_else(|| PublicError::invalid("worker request must be an object"))?;
    let id = object
        .remove("id")
        .filter(|id| id.is_string() || id.is_number())
        .ok_or_else(|| PublicError::invalid("worker request needs a string or numeric id"))?;
    let method = object
        .remove("method")
        .and_then(|method| method.as_str().map(str::to_owned))
        .filter(|method| !method.is_empty() && method.len() <= 100)
        .ok_or_else(|| PublicError::invalid("worker request needs a bounded method"))?;
    let mut args = object.remove("args").unwrap_or_else(|| json!({}));
    let args_object = args
        .as_object_mut()
        .ok_or_else(|| PublicError::invalid("worker args must be an object"))?;
    for (key, value) in std::mem::take(object) {
        if args_object.insert(key.clone(), value).is_some() {
            return Err(PublicError::invalid(format!(
                "duplicate worker argument: {key}"
            )));
        }
    }
    Ok((id, method, args))
}
pub(super) fn reply(id: Value, result: PublicResult<Value>) -> Value {
    match result {
        Ok(result) => json!({"id":id,"ok":true,"result":result}),
        Err(error) => {
            json!({"id":id,"ok":false,"error":{"code":error.code,"message":error.message,"details":error.details}})
        }
    }
}

pub(super) async fn serve<R: AsyncRead + Unpin, W: AsyncWrite + Unpin + Send + 'static>(
    factory: SessionFactory,
    input: R,
    output: W,
    shutdown: CancellationToken,
    slots: Option<Arc<tokio::sync::Semaphore>>,
    session_id: Option<String>,
) -> Result<bool, String> {
    let output: Output = Arc::new(tokio::sync::Mutex::new(Box::new(output)));
    let mut reader = BufReader::new(input);
    loop {
        let bytes = tokio::select! {_=shutdown.cancelled()=>return Ok(false),line=line(&mut reader)=>line.map_err(|error|error.to_string())?};
        let Some(bytes) = bytes else {
            return Ok(false);
        };
        let received_at = Instant::now();
        let parsed = serde_json::from_slice::<Value>(&bytes)
            .map_err(|error| PublicError::invalid(error.to_string()))
            .and_then(envelope);
        let (id, method, args) = match parsed {
            Ok(input) => input,
            Err(error) => {
                write(&output, reply(Value::Null, Err(error))).await?;
                continue;
            }
        };
        if let Err(error) = line_limit(&method, &bytes) {
            write(&output, reply(id, Err(error))).await?;
            continue;
        }
        if ["ping", "health", "worker_health"].contains(&method.as_str()) {
            write(&output, reply(id, health(factory.engine.clone()).await)).await?;
            continue;
        }
        if method == "wait_cancel" {
            write(&output, reply(id, super::worker_waits::cancel(&args))).await?;
            continue;
        }
        if method == "shutdown_if_idle" {
            let result = shutdown_idle(factory.engine.clone(), args).await;
            let accepted = result.as_ref().is_ok_and(|value| value["stopping"] == true);
            write(&output, reply(id, result)).await?;
            return Ok(accepted);
        }
        let slot = if let Some(slots) = &slots {
            match slots.clone().try_acquire_owned() {
                Ok(slot) => Some(slot),
                Err(_) => {
                    write(
                        &output,
                        reply(
                            id,
                            Err(PublicError {
                                code: "worker_busy".into(),
                                message: "worker connection capacity is full; no action was sent"
                                    .into(),
                                details: json!({"delivery":"not_delivered"}),
                            }),
                        ),
                    )
                    .await?;
                    return Ok(false);
                }
            }
        } else {
            None
        };
        let server = factory
            .create(session_id.unwrap_or_else(|| uuid::Uuid::new_v4().to_string()))
            .await?;
        let input = std::io::Cursor::new(bytes).chain(reader);
        let result = super::worker_transport::serve_registered(
            server,
            input,
            output,
            shutdown,
            Some(received_at),
        )
        .await;
        drop(slot);
        return result;
    }
}

pub(super) async fn health(engine: Arc<dyn mcu_engine::EngineService>) -> PublicResult<Value> {
    tokio::task::spawn_blocking(move || {
        let request = serde_json::from_value(json!({"method":"health"}))
            .map_err(|error| PublicError::invalid(error.to_string()))?;
        let response = engine
            .handle_controlled(
                request,
                mcu_protocol::TraceContext::root(),
                mcu_engine::RequestControl::with_timeout(Duration::from_secs(2)),
            )
            .map_err(|error| PublicError {
                code: error.code().into(),
                message: error.to_string(),
                details: error.details().cloned().unwrap_or(Value::Null),
            })?;
        let mut response = serde_json::to_value(response)
            .map_err(|error| PublicError::invalid(error.to_string()))?;
        let mut data = response
            .get_mut("data")
            .map(Value::take)
            .unwrap_or_else(|| json!({}));
        let identity = super::worker_identity::identity().map_err(PublicError::invalid)?;
        data.as_object_mut()
            .ok_or_else(|| PublicError::invalid("health reply is not an object"))?
            .extend(identity.as_object().unwrap().clone());
        Ok(data)
    })
    .await
    .map_err(|error| PublicError::invalid(error.to_string()))?
}

pub(super) async fn shutdown_idle(
    engine: Arc<dyn mcu_engine::EngineService>,
    args: Value,
) -> PublicResult<Value> {
    tokio::task::spawn_blocking(move||{
        let control=mcu_engine::RequestControl::for_session(format!("worker-idle-{}",uuid::Uuid::new_v4()));
        let status=engine.handle_controlled(serde_json::from_value(json!({"method":"lifecycle","action":"status"})).unwrap(),mcu_protocol::TraceContext::root(),control.clone()).map_err(|error|PublicError::invalid(error.to_string()))?;
        let status=serde_json::to_value(status).unwrap();let identity=args.get("expectedInstanceId").cloned().unwrap_or_else(||status["data"]["instanceId"].clone());
        let result=engine.handle_controlled(serde_json::from_value(json!({"method":"lifecycle","action":"shutdown_if_idle","expectedInstanceId":identity})).map_err(|error|PublicError::invalid(error.to_string()))?,mcu_protocol::TraceContext::root(),control).map_err(|error|PublicError::invalid(error.to_string()))?;
        let result=serde_json::to_value(result).unwrap()["data"].clone();
        if result["accepted"]!=true{return Err(PublicError{code:"active_sessions".into(),message:"the app still owns active sessions or background resources".into(),details:result});}Ok(result)
    }).await.map_err(|error|PublicError::invalid(error.to_string()))?
}
