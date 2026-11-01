//! Bounded routing between native messages and authenticated scoped clients.
use super::*;

pub(super) fn queue_reply(state: &State, client: &ClientSlot, message: &Value) -> bool {
    let Ok(text) = serde_json::to_string(message) else {
        return false;
    };
    let limit = if client.content {
        MAX_CONTENT_PACKET
    } else {
        MAX_ROUTED_PACKET
    };
    if text.len() > limit {
        return false;
    }
    let Ok(budget) = state
        .response_budget
        .clone()
        .try_acquire_many_owned(text.len() as u32)
    else {
        return false;
    };
    client
        .outgoing
        .try_send(Outgoing {
            text,
            _budget: budget,
        })
        .is_ok()
}

pub(super) fn route_native(state: &State, packet: Value) {
    if packet["type"] != "cdp" {
        return;
    }
    let Some(client_id) = packet["clientId"].as_str() else {
        return;
    };
    let Some(message) = packet.get("message").filter(|message| message.is_object()) else {
        return;
    };
    let mut clients = state.clients.lock().expect("browser clients lock");
    let Some(client) = clients.get_mut(client_id) else {
        return;
    };
    if let Some(id) = message["id"].as_u64() {
        if !client.pending.remove(&id) {
            return;
        }
        if message.get("result").is_none() && !message["error"].is_object() {
            state
                .telemetry
                .event(Level::Debug, "browser_reply_invalid", None)
                .emit();
            client.stopped.cancel();
            return;
        }
    } else if !message["method"]
        .as_str()
        .is_some_and(|method| method.starts_with("Target."))
    {
        return;
    }
    if queue_reply(state, client, message) {
        return;
    }
    // A slow peer cannot retain unbounded response/event content or silently lose an event.
    state
        .telemetry
        .event(Level::Debug, "browser_reply_queue_failed", None)
        .emit();
    client.stopped.cancel();
}

pub(super) fn receive_client(
    state: &State,
    client_id: &str,
    scope: &Handshake,
    text: &str,
) -> bool {
    // Bound allocation before parsing; the migration transport has no large-content operation.
    if text.len() > MAX_CLIENT_PACKET {
        return false;
    }
    let Ok(packet) = serde_json::from_str::<Value>(text) else {
        return false;
    };
    let Some(id) = packet["id"]
        .as_u64()
        .filter(|id| *id > 0 && *id < (1_u64 << 53))
    else {
        return false;
    };
    let Ok(request) = serde_json::from_value::<BrowserRequest>(packet.clone()) else {
        return false;
    };
    let mut clients = state.clients.lock().expect("browser clients lock");
    let Some(client) = clients.get_mut(client_id) else {
        return false;
    };
    if client.pending.len() >= MAX_PENDING_REQUESTS || client.pending.contains(&id) {
        return false;
    }
    let invalid_scope = request
        .params
        .get("tabId")
        .is_some_and(|tab| tab.as_i64() != scope.tab_id)
        || (matches!(
            request.method.as_str(),
            "Target.attachToTarget" | "Target.detachFromTarget"
        ) && scope.tab_id.is_none());
    if let Err(error) = validate_request_mode(&request, scope.content).and_then(|()| {
        if invalid_scope {
            Err(crate::BrowserError::Scope(
                "tab outside selected scope".into(),
            ))
        } else {
            Ok(())
        }
    }) {
        let code = if matches!(error, crate::BrowserError::Unsupported) {
            -32601
        } else {
            -32602
        };
        let label = if code == -32601 {
            "unsupported_api"
        } else {
            "browser_scope_denied"
        };
        state
            .telemetry
            .event(Level::Debug, "browser_dispatch_refused", None)
            .signed("code", code)
            .emit();
        return queue_reply(
            state,
            client,
            &json!({"id":id,"error":{"code":code,"message":label}}),
        );
    }
    client.pending.insert(id);
    // Only whitelisted fields are forwarded. Task/client/tab identity in packet data is ignored.
    let native = json!({"type":"cdp","clientId":client_id,"message":{
        "id":id,"method":request.method,"params":request.params}});
    state.native.try_send(native).is_ok()
}
