use super::State;
use serde_json::{Value, json};
use std::{sync::Arc, time::Duration};

pub(super) async fn authorize_packet(state: &State, packet: &mut Value) -> bool {
    if packet["message"]["method"] != "MacOSComputerUse.rust" {
        return true;
    }
    let Some(client_id) = packet["clientId"].as_str().map(str::to_owned) else {
        return false;
    };
    let task = state
        .clients
        .lock()
        .expect("browser clients lock")
        .get(&client_id)
        .filter(|client| client.content && !client.stopped.is_cancelled())
        .map(|client| {
            (
                client.operator_session.clone(),
                client.authority_identity.clone(),
            )
        });
    let Some((task, identity)) = task else {
        return false;
    };
    let Some(authority) = &state.policy else {
        return false;
    };
    let rules = authority
        .authorize(
            &task,
            state.endpoint.browser_pid,
            state.endpoint.isolated.is_some(),
            &identity,
        )
        .await;
    let mut clients = state.clients.lock().expect("browser clients lock");
    let Some(client) = clients
        .get_mut(&client_id)
        .filter(|client| !client.stopped.is_cancelled())
    else {
        return false;
    };
    match rules {
        Ok(rules) => {
            packet["message"]["params"]["policy"] = json!(rules);
            true
        }
        Err(error) => {
            state
                .telemetry
                .event(
                    mcu_telemetry::Level::Debug,
                    "browser_policy_dispatch_refused",
                    None,
                )
                .flag(
                    "stopped",
                    matches!(
                        &error,
                        crate::BrowserError::Policy("browser_stopped_by_user")
                    ),
                )
                .flag(
                    "identity_changed",
                    matches!(
                        &error,
                        crate::BrowserError::Policy("browser_policy_changed")
                    ),
                )
                .flag(
                    "owner_mismatch",
                    matches!(
                        &error,
                        crate::BrowserError::Policy("browser_session_owner_mismatch")
                    ),
                )
                .emit();
            let id = packet["message"]["id"].as_u64().unwrap_or(0);
            client.pending.remove(&id);
            let code = if matches!(
                error,
                crate::BrowserError::Policy("browser_stopped_by_user")
            ) {
                -32041
            } else {
                -32040
            };
            if !super::queue_reply(
                state,
                client,
                &json!({"id":id,"error":{"code":code,"message":"browser policy refused dispatch"}}),
            ) {
                client.stopped.cancel();
            }
            false
        }
    }
}

pub(super) async fn watch(state: Arc<State>) {
    let Some(authority) = &state.policy else {
        return;
    };
    let mut last_rules = String::new();
    loop {
        let clients: Vec<_> = state
            .clients
            .lock()
            .expect("browser clients lock")
            .iter()
            .filter(|(_, client)| client.content && !client.stopped.is_cancelled())
            .map(|(id, client)| {
                (
                    id.clone(),
                    client.operator_session.clone(),
                    client.authority_identity.clone(),
                )
            })
            .collect();
        if clients.is_empty() {
            tokio::select! { _ = state.stopped.cancelled() => return, _ = state.policy_changed.notified() => {} }
            continue;
        }
        for (id, task, identity) in clients {
            if state.stopped.is_cancelled() {
                return;
            }
            match authority
                .authorize(
                    &task,
                    state.endpoint.browser_pid,
                    state.endpoint.isolated.is_some(),
                    &identity,
                )
                .await
            {
                Ok(rules) => {
                    let encoded = serde_json::to_string(&rules).unwrap_or_default();
                    if encoded != last_rules {
                        if state
                            .native
                            .try_send(json!({"type":"rust_policy","rules":rules.rules,"legacy":rules.legacy}))
                            .is_err()
                        {
                            state.stopped.cancel();
                            return;
                        }
                        last_rules = encoded;
                    }
                }
                Err(error) => {
                    state
                        .telemetry
                        .event(
                            mcu_telemetry::Level::Debug,
                            "browser_policy_watch_refused",
                            None,
                        )
                        .flag(
                            "stopped",
                            matches!(
                                &error,
                                crate::BrowserError::Policy("browser_stopped_by_user")
                            ),
                        )
                        .flag(
                            "identity_changed",
                            matches!(
                                &error,
                                crate::BrowserError::Policy("browser_policy_changed")
                            ),
                        )
                        .flag(
                            "owner_mismatch",
                            matches!(
                                &error,
                                crate::BrowserError::Policy("browser_session_owner_mismatch")
                            ),
                        )
                        .emit();
                    if let Some(client) =
                        state.clients.lock().expect("browser clients lock").get(&id)
                    {
                        client.stopped.cancel();
                    }
                    if state
                        .native
                        .try_send(json!({"type":"client_stop","clientIds":[id]}))
                        .is_err()
                    {
                        state.stopped.cancel();
                        return;
                    }
                }
            }
        }
        tokio::select! {
            _ = state.stopped.cancelled() => return,
            _ = state.policy_changed.notified() => {},
            _ = tokio::time::sleep(Duration::from_millis(500)) => {},
        }
    }
}
