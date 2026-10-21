//! VM-only process E2E driver. Exercises the public trait without linking a JS implementation.

use std::{error::Error, sync::Arc, time::Duration};

use mcu_browser::{
    BrowserClient, BrowserControl, BrowserEndpoint, BrowserError, BrowserRequest, BrowserTransport,
    discover, native,
};
use serde_json::{Value, json};
use tokio::io::AsyncWriteExt;
use tokio_util::sync::CancellationToken;

fn in_vm() -> bool {
    #[cfg(target_os = "macos")]
    {
        let mut present = 0_i32;
        let mut length = size_of_val(&present);
        // SAFETY: this reads one fixed-size public sysctl and changes no system state.
        std::env::var("MACOS_COMPUTER_USE_E2E_VM").as_deref() == Ok("1")
            && unsafe {
                libc::sysctlbyname(
                    c"kern.hv_vmm_present".as_ptr(),
                    (&raw mut present).cast(),
                    &raw mut length,
                    std::ptr::null_mut(),
                    0,
                )
            } == 0
            && present == 1
    }
    #[cfg(not(target_os = "macos"))]
    false
}

fn request(probe: &str) -> BrowserRequest {
    BrowserRequest {
        method: "Browser.getVersion".into(),
        params: json!({"probe":probe}),
        session_id: None,
    }
}

async fn connect(endpoint: &BrowserEndpoint, tab: i64) -> Result<Arc<BrowserClient>, BrowserError> {
    BrowserClient::connect(endpoint, Some(tab), "transport-e2e")
        .await
        .map(Arc::new)
}

fn command(method: &str) -> BrowserRequest {
    BrowserRequest {
        method: method.into(),
        params: json!({}),
        session_id: None,
    }
}

async fn extension(task_id: &str) -> Result<Value, Box<dyn Error>> {
    let endpoints = discover(task_id).await;
    let endpoint = endpoints
        .first()
        .filter(|_| endpoints.len() == 1)
        .ok_or("expected exactly one real extension endpoint")?;
    let inventory = Arc::new(BrowserClient::connect(endpoint, None, task_id).await?);
    let tabs = inventory
        .call(
            command("MacOSComputerUse.listTabs"),
            BrowserControl::default(),
        )
        .await?;
    let tabs = tabs["tabs"].as_array().ok_or("tab inventory missing")?;
    let tab_id = tabs
        .iter()
        .filter_map(|tab| tab["id"].as_i64())
        .find(|id| *id > 0 && *id <= i32::MAX as i64)
        .ok_or("tab inventory has no selectable tab")?;
    let scoped = Arc::new(BrowserClient::connect(endpoint, Some(tab_id), task_id).await?);
    let version = scoped
        .call(command("Browser.getVersion"), BrowserControl::default())
        .await?;
    assert!(version["protocolVersion"].is_string());
    assert!(version["product"].is_string());
    scoped
        .call(
            command("MacOSComputerUse.endTask"),
            BrowserControl::default(),
        )
        .await?;
    scoped.close();
    inventory.close();
    Ok(json!({
        "outcome":"passed", "scenarios":1, "tabCount":tabs.len(),
        "scoped":true, "versionMetadata":true
    }))
}

async fn held_call(endpoint: &BrowserEndpoint, kind: &'static str) -> Result<(), Box<dyn Error>> {
    let client = connect(endpoint, 41).await?;
    let mut events = client.events();
    let control = BrowserControl {
        deadline: Duration::from_secs(3),
        cancellation: CancellationToken::new(),
    };
    let cancel = control.cancellation.clone();
    let request_client = client.clone();
    let mut pending =
        tokio::spawn(async move { request_client.call(request(kind), control).await });
    let event = tokio::time::timeout(Duration::from_secs(2), events.recv()).await??;
    assert_eq!(event["method"], "Target.probeHeld");
    match kind {
        "cancel" => cancel.cancel(),
        "drop" => pending.abort(),
        "crash" => {
            // Receipt of this second request proves the held-event traversed the host and caller.
            // The framed peer kills the host now, with both requests known to be in flight.
            assert!(matches!(
                client
                    .call(request("crash-now"), BrowserControl::default())
                    .await,
                Err(BrowserError::Uncertain(_))
            ));
        }
        _ => unreachable!(),
    }
    let outcome = tokio::time::timeout(Duration::from_secs(4), &mut pending).await?;
    if kind == "drop" {
        assert!(outcome.is_err_and(|error| error.is_cancelled()));
    } else {
        assert!(matches!(outcome?, Err(BrowserError::Uncertain(_))));
    }
    assert!(matches!(
        client
            .call(request("after-stop"), BrowserControl::default())
            .await,
        Err(BrowserError::Unavailable(_))
    ));
    Ok(())
}

async fn contract(endpoint_id: &str) -> Result<Value, Box<dyn Error>> {
    let endpoints = discover("transport-e2e").await;
    let endpoint = endpoints
        .iter()
        .find(|endpoint| endpoint.id == endpoint_id)
        .ok_or("fixture endpoint not discovered")?;
    let client = connect(endpoint, 41).await?;
    let other = connect(endpoint, 42).await?;
    assert_eq!(client.scope().tab_id, Some(41));
    let mut events = client.events();
    let mut other_events = other.events();
    let (first, second) = tokio::join!(
        client.call(request("first"), BrowserControl::default()),
        client.call(request("second"), BrowserControl::default())
    );
    assert_eq!(first?["probe"], "first");
    assert_eq!(second?["probe"], "second");
    let other_result = other
        .call(request("scope"), BrowserControl::default())
        .await?;
    assert_eq!(other_result["tabId"], 42);
    let discover_request = BrowserRequest {
        method: "Target.setDiscoverTargets".into(),
        params: json!({"discover":true}),
        session_id: None,
    };
    client
        .call(discover_request, BrowserControl::default())
        .await?;
    let event = tokio::time::timeout(Duration::from_secs(2), events.recv()).await??;
    assert_eq!(event["params"]["tabId"], 41);
    assert!(matches!(
        other_events.try_recv(),
        Err(tokio::sync::broadcast::error::TryRecvError::Empty)
    ));
    assert!(matches!(
        client
            .call(request("remote-error"), BrowserControl::default())
            .await,
        Err(BrowserError::Remote { code: -32042 })
    ));
    let unsupported = BrowserRequest {
        method: "Runtime.evaluate".into(),
        params: json!({"expression":"private-canary"}),
        session_id: None,
    };
    assert!(matches!(
        client.call(unsupported, BrowserControl::default()).await,
        Err(BrowserError::Unsupported)
    ));
    let mut session = request("nested-session");
    session.session_id = Some("tab-42".into());
    assert!(matches!(
        client.call(session, BrowserControl::default()).await,
        Err(BrowserError::Unsupported)
    ));
    let cancelled = CancellationToken::new();
    cancelled.cancel();
    assert!(matches!(
        client
            .call(
                request("pre-cancel"),
                BrowserControl {
                    cancellation: cancelled,
                    ..BrowserControl::default()
                }
            )
            .await,
        Err(BrowserError::Cancelled)
    ));
    assert!(matches!(
        client
            .call(
                request("zero-deadline"),
                BrowserControl {
                    deadline: Duration::ZERO,
                    ..BrowserControl::default()
                }
            )
            .await,
        Err(BrowserError::Timeout)
    ));
    assert_eq!(
        client
            .call(request("still-live"), BrowserControl::default())
            .await?["tabId"],
        41
    );
    let timeout_client = connect(endpoint, 41).await?;
    assert!(matches!(
        timeout_client
            .call(
                request("timeout"),
                BrowserControl {
                    deadline: Duration::from_millis(200),
                    ..BrowserControl::default()
                }
            )
            .await,
        Err(BrowserError::Uncertain(_))
    ));
    assert!(matches!(
        timeout_client
            .call(request("after-stop"), BrowserControl::default())
            .await,
        Err(BrowserError::Unavailable(_))
    ));
    held_call(endpoint, "cancel").await?;
    held_call(endpoint, "drop").await?;
    for _ in 0..80 {
        client
            .call(request("lag-event"), BrowserControl::default())
            .await?;
    }
    assert!(matches!(
        events.try_recv(),
        Err(tokio::sync::broadcast::error::TryRecvError::Lagged(_))
    ));
    client.close();
    other.close();
    Ok(json!({"outcome":"passed","scenarios":13,"contract":"BrowserTransport-v1"}))
}

#[tokio::main]
async fn main() -> Result<(), Box<dyn Error>> {
    if !in_vm() {
        return Err("browser transport probe requires an actual test VM".into());
    }
    let args: Vec<_> = std::env::args().skip(1).collect();
    let mut output = native::stdout_transport()?;
    let result = match args.first().map(String::as_str) {
        Some("contract") => contract(args.get(1).ok_or("endpoint id required")?).await?,
        Some("discover") => {
            json!({"outcome":"passed", "endpoints": discover(args.get(1).ok_or("task required")?).await
            .into_iter().map(|endpoint| json!({"pid":endpoint.pid,"id":endpoint.id})).collect::<Vec<_>>() })
        }
        Some("extension") => extension(args.get(1).ok_or("task required")?).await?,
        Some("peer-failure") => {
            let endpoint_id = args.get(1).ok_or("endpoint id required")?;
            let endpoints = discover("transport-e2e").await;
            let endpoint = endpoints
                .iter()
                .find(|endpoint| &endpoint.id == endpoint_id)
                .ok_or("wire peer not discovered")?;
            let client = connect(endpoint, 41).await?;
            let mut events = client.events();
            let call = tokio::time::timeout(
                Duration::from_secs(2),
                client.call(request("peer-failure"), BrowserControl::default()),
            )
            .await
            .map_err(|_| "malformed peer call did not settle")?;
            assert!(matches!(call, Err(BrowserError::Uncertain(_))));
            let event = tokio::time::timeout(Duration::from_secs(2), events.recv())
                .await
                .map_err(|_| "malformed peer did not publish transport closure")??;
            assert_eq!(event["method"], "MacOSComputerUse.transportClosed");
            assert!(matches!(
                client
                    .call(request("after-stop"), BrowserControl::default())
                    .await,
                Err(BrowserError::Unavailable(_))
            ));
            json!({"outcome":"passed","scenarios":1})
        }
        Some("crash") => {
            let endpoint_id = args.get(1).ok_or("endpoint id required")?;
            let endpoints = discover("transport-e2e").await;
            let endpoint = endpoints
                .iter()
                .find(|endpoint| &endpoint.id == endpoint_id)
                .ok_or("endpoint missing")?;
            held_call(endpoint, "crash").await?;
            assert!(
                !discover("transport-e2e")
                    .await
                    .iter()
                    .any(|endpoint| &endpoint.id == endpoint_id)
            );
            json!({"outcome":"passed","scenarios":1})
        }
        Some("chunks") => {
            let packet = json!({"type":"cdp","clientId":"chunk-client","message":{
                "id":1,"method":"Future.authorizedTransfer","params":{"payload":"λ".repeat(700_000)}}});
            assert!(native::write_packet(&mut output, &packet, 1).await.is_err());
            native::write_packet(&mut output, &packet, 2).await?;
            return Ok(());
        }
        _ => {
            return Err(
                "expected contract, discover, extension, peer-failure, crash or chunks".into(),
            );
        }
    };
    output.write_all(format!("{result}\n").as_bytes()).await?;
    Ok(())
}
