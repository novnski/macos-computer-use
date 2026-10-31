use super::{
    MigrationServer,
    production::{PublicError, PublicResult},
};
use serde_json::{Value, json};
use std::{
    collections::HashMap,
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};
use tokio::io::{AsyncBufRead, AsyncBufReadExt, AsyncRead, AsyncWrite, AsyncWriteExt, BufReader};
use tokio_util::sync::CancellationToken;

type Output = Arc<tokio::sync::Mutex<Box<dyn AsyncWrite + Unpin + Send>>>;
const MAX_LINE: usize = 16 * 1024 * 1024 + 65536;

async fn line<R: AsyncBufRead + Unpin>(reader: &mut R) -> std::io::Result<Option<Vec<u8>>> {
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
                "worker request exceeds 16 MiB",
            ));
        }
        line.extend_from_slice(&available[..count]);
        reader.consume(count);
        if end.is_some() {
            return Ok(Some(line));
        }
    }
}

async fn write(output: &Output, value: Value) -> Result<(), String> {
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
fn envelope(mut input: Value) -> PublicResult<(Value, String, Value)> {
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
fn reply(id: Value, result: PublicResult<Value>) -> Value {
    match result {
        Ok(result) => json!({"id":id,"ok":true,"result":result}),
        Err(error) => {
            json!({"id":id,"ok":false,"error":{"code":error.code,"message":error.message,"details":error.details}})
        }
    }
}

pub(super) async fn serve<R: AsyncRead + Unpin, W: AsyncWrite + Unpin + Send + 'static>(
    server: MigrationServer,
    input: R,
    output: W,
    shutdown: CancellationToken,
) -> Result<bool, String> {
    let output: Output = Arc::new(tokio::sync::Mutex::new(Box::new(output)));
    let mut reader = BufReader::new(input);
    let mut tasks = tokio::task::JoinSet::new();
    let pending = Arc::new(Mutex::new(HashMap::<String, CancellationToken>::new()));
    let queue = Arc::new(tokio::sync::Mutex::new(()));
    let mut shutdown_request = None;
    let mut failure = None;
    loop {
        let received =
            tokio::select! {_=shutdown.cancelled()=>break,value=line(&mut reader)=>value};
        let bytes = match received {
            Ok(Some(bytes)) => bytes,
            Ok(None) => break,
            Err(error) => {
                failure = Some(error.to_string());
                break;
            }
        };
        let parsed = serde_json::from_slice::<Value>(&bytes)
            .map_err(|error| PublicError::invalid(error.to_string()))
            .and_then(envelope);
        let (id, method, mut args) = match parsed {
            Ok(parsed) => parsed,
            Err(error) => {
                if let Err(error) = write(&output, reply(Value::Null, Err(error))).await {
                    failure = Some(error);
                    break;
                }
                continue;
            }
        };
        if method == "shutdown_if_idle" {
            shutdown_request = Some((id, args));
            break;
        }
        if method == "wait_cancel" {
            if let Err(error) = write(&output, reply(id, super::worker_waits::cancel(&args))).await
            {
                failure = Some(error);
                break;
            }
            continue;
        }
        if method == "cancel" {
            let Some(key) = args.get("requestId").map(Value::to_string) else {
                if let Err(error) = write(
                    &output,
                    reply(id, Err(PublicError::invalid("cancel requires requestId"))),
                )
                .await
                {
                    failure = Some(error);
                    break;
                }
                continue;
            };
            let found = pending.lock().expect("worker pending").get(&key).cloned();
            if let Some(token) = &found {
                token.cancel();
            }
            if let Err(error) =
                write(&output, reply(id, Ok(json!({"cancelled":found.is_some()})))).await
            {
                failure = Some(error);
                break;
            }
            continue;
        }
        let key = id.to_string();
        let token = server.lifetime.child_token();
        let duplicate = {
            let pending = pending.lock().expect("worker pending");
            pending.contains_key(&key) || pending.len() >= 64
        };
        if duplicate {
            if let Err(error) = write(
                &output,
                reply(
                    id,
                    Err(PublicError::invalid(
                        "duplicate ID or too many in-flight requests",
                    )),
                ),
            )
            .await
            {
                failure = Some(error);
                break;
            }
            continue;
        }
        pending
            .lock()
            .expect("worker pending")
            .insert(key.clone(), token.clone());
        let server = server.clone();
        let output = output.clone();
        let pending = pending.clone();
        let queue = queue.clone();
        tasks.spawn(async move{
            let started=Instant::now();let progress=args.as_object_mut().unwrap().remove("progress")==Some(Value::Bool(true));
            let deadline=args.as_object_mut().unwrap().remove("deadlineMs").and_then(|value|value.as_u64()).unwrap_or(60_000).clamp(1,i32::MAX as u64);
            let timing=args.as_object_mut().unwrap().remove("timings")==Some(Value::Bool(true));
            let label=args.as_object_mut().unwrap().remove("activityClient").and_then(|value|value["name"].as_str().map(str::to_owned));
            if label.is_some(){*server.client_label.lock().expect("client label")=label;}
            let wait_id=if method=="wait"{Some(args.as_object_mut().unwrap().remove("waitId").and_then(|value|value.as_str().map(str::to_owned)).unwrap_or_else(||uuid::Uuid::new_v4().to_string()))}else{None};
            let registration=wait_id.as_ref().map(|id|super::worker_waits::register(id,token.clone())).transpose();
            let result=match registration{
                Err(error)=>Err(error),
                Ok(_registration)=>{
                    let run=async{
                        let _serial=if method=="wait"{None}else{Some(queue.lock().await)};
                        if token.is_cancelled(){return Err(PublicError{code:if method=="wait"{"wait_cancelled"}else{"cancelled"}.into(),message:"request cancelled before dispatch".into(),details:json!({"delivery":"not_delivered"})});}
                        server.worker_request(&method,args.clone(),token.clone()).await
                    };
                    tokio::pin!(run);
                    if progress{let _=write(&output,json!({"id":id,"progress":{"phase":"dispatching"}})).await;}
                    let mut interval=tokio::time::interval(Duration::from_secs(2));interval.tick().await;
                    let timeout=tokio::time::sleep(Duration::from_millis(deadline));tokio::pin!(timeout);
                    loop{tokio::select!{
                        result=&mut run=>break result,
                        _=&mut timeout=>{token.cancel();break run.await;},
                        _=interval.tick(),if progress=>{let _=write(&output,json!({"id":id,"progress":{"phase":"waiting for native reply"}})).await;}
                    }}
                }
            };
            let result=result.map(|mut data|{if let Some(wait_id)=wait_id{data["waitId"]=json!(wait_id);}if timing{data["adapterElapsedMs"]=json!(started.elapsed().as_secs_f64()*1000.0);}data});
            let result=if method=="wait"&&token.is_cancelled(){Err(PublicError{code:"wait_cancelled".into(),message:"wait cancelled; observers were removed".into(),details:json!({"delivery":"not_delivered"})})}else{result};
            let _=write(&output,reply(id,result)).await;
            pending.lock().expect("worker pending").remove(&key);
        });
        while let Some(result) = tasks.try_join_next() {
            if let Err(error) = result {
                failure = Some(error.to_string());
            }
        }
    }
    server.lifetime.cancel();
    for token in pending.lock().expect("worker pending").values() {
        token.cancel();
    }
    while let Some(result) = tasks.join_next().await {
        if let Err(error) = result {
            failure = Some(error.to_string());
        }
    }
    let engine = server.engine.clone();
    super::runtime_session::cleanup(server).await?;
    if let Some((id, args)) = shutdown_request {
        let result = shutdown_idle(engine, args).await;
        let accepted = result.as_ref().is_ok_and(|value| value["stopping"] == true);
        write(&output, reply(id, result)).await?;
        return Ok(accepted);
    }
    if let Some(error) = failure {
        return Err(error);
    }
    Ok(false)
}

async fn shutdown_idle(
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
