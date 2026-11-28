use super::{
    MigrationServer,
    production_errors::PublicError,
    worker_control::{Output, envelope, health, line, reply, shutdown_idle, write},
};
use serde_json::{Value, json};
use std::{
    collections::HashMap,
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};
use tokio::io::{AsyncRead, BufReader};
use tokio_util::sync::CancellationToken;

pub(super) async fn serve_registered<R: AsyncRead + Unpin>(
    server: MigrationServer,
    input: R,
    output: Output,
    shutdown: CancellationToken,
    mut first_received: Option<Instant>,
) -> Result<bool, String> {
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
        let received_at = first_received.take().unwrap_or_else(Instant::now);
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
        if let Err(error) = super::worker_control::line_limit(&method, &bytes) {
            if let Err(error) = write(&output, reply(id, Err(error))).await {
                failure = Some(error);
                break;
            }
            continue;
        }
        if method == "shutdown_if_idle" {
            shutdown_request = Some((id, args));
            break;
        }
        if ["ping", "health", "worker_health"].contains(&method.as_str()) {
            if let Err(error) = write(&output, reply(id, health(server.engine.clone()).await)).await
            {
                failure = Some(error);
                break;
            }
            continue;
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
            let deadline_at=received_at+Duration::from_millis(deadline);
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
                        super::REQUEST_DEADLINE.scope(deadline_at,server.worker_request(&method,args.clone(),token.clone())).await
                    };
                    tokio::pin!(run);
                    if progress{let _=write(&output,json!({"id":id,"progress":{"phase":"dispatching"}})).await;}
                    let mut interval=tokio::time::interval(Duration::from_secs(2));interval.tick().await;
                    let timeout=tokio::time::sleep_until(deadline_at.into());tokio::pin!(timeout);
                    loop{tokio::select!{
                        result=&mut run=>break result,
                        _=&mut timeout=>{token.cancel();break run.await;},
                        _=interval.tick(),if progress=>{let _=write(&output,json!({"id":id,"progress":{"phase":"waiting for native reply"}})).await;}
                    }}
                }
            };
            let result=result.map(|mut data|{
                if let Some(wait_id)=wait_id{data["waitId"]=json!(wait_id);}
                if timing{data["adapterElapsedMs"]=json!(started.elapsed().as_secs_f64()*1000.0);}
                data
            });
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
