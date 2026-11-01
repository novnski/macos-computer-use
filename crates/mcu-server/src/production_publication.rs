//! Request-local provenance for direct MCP observation publication.
use std::{
    future::Future,
    sync::{Arc, Mutex},
};

use mcu_engine::{EngineResponse, PerceptionResult};
use rmcp::model::{CallToolResult, ContentBlock};
use serde_json::Value;

use super::production_shape::{ResultShape, ShapeDelivery};

pub(super) const PUBLICATION_NOTICE: &str = "The observation could not be confirmed for subsequent input. Obtain a fresh observation; preserve the reported action outcome and do not replay any dispatched action.";

impl super::MigrationServer {
    pub(super) async fn published_probe_observation(
        &self,
        observation: mcu_engine::Observation,
        format: super::RustObserveFormat,
        filter: super::RustObserveFilter,
        include_blockers: bool,
        trace: mcu_protocol::TraceContext,
        cancellation: tokio_util::sync::CancellationToken,
    ) -> CallToolResult {
        let id = observation.observation_id.clone();
        let mut result = super::present_observation(observation, format, filter, include_blockers);
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(2);
        if self
            .commit_observation_publication(id, trace, cancellation, deadline)
            .await
            .is_err()
        {
            publication_unconfirmed(&mut result, true);
        }
        result
    }

    /// Commits one already-published owner-bound look at the handler handoff boundary.
    pub(super) async fn commit_observation_publication(
        &self,
        observation_id: String,
        trace: mcu_protocol::TraceContext,
        cancellation: tokio_util::sync::CancellationToken,
        deadline: std::time::Instant,
    ) -> Result<(), mcu_engine::EngineError> {
        let response = self
            .engine_caller()
            .call(
                mcu_engine::EngineRequest::ObservationPublished { observation_id },
                trace,
                cancellation,
                Some(deadline),
                std::time::Duration::ZERO,
            )
            .await?;
        match response {
            EngineResponse::ObservationPublished => Ok(()),
            _ => Err(mcu_engine::EngineError::Transport(
                "engine returned a mismatched observation publication response".into(),
            )),
        }
    }

    /// Commit only already-witnessed JS results. The publication guard is held across
    /// engine calls so a concurrent reset cannot report completion first.
    pub(super) async fn commit_js_publications(
        &self,
        publications: Vec<super::js_output_shape::JsPublication>,
        trace: mcu_protocol::TraceContext,
        cancellation: tokio_util::sync::CancellationToken,
        deadline: std::time::Instant,
    ) -> bool {
        let Some(first) = publications.first() else {
            return true;
        };
        let generation = first.generation;
        if publications
            .iter()
            .any(|item| item.generation != generation)
        {
            return false;
        }
        let reset = first.reset_cancellation.clone();
        let Ok(permit) = self
            .javascript
            .lock_publication(generation, &reset, &cancellation, deadline)
            .await
        else {
            return false;
        };
        let mut seen = std::collections::HashSet::new();
        let mut confirmed = true;
        for publication in publications.into_iter().rev() {
            if !seen.insert(publication.app_pid) {
                continue;
            }
            if cancellation.is_cancelled()
                || publication.reset_cancellation.is_cancelled()
                || std::time::Instant::now() >= deadline
            {
                confirmed = false;
                break;
            }
            let guarded = cancellation.child_token();
            let commit = self.commit_observation_publication(
                publication.observation_id,
                trace.child(),
                guarded.clone(),
                deadline,
            );
            tokio::pin!(commit);
            let result = tokio::select! {
                result = &mut commit => result,
                _ = publication.reset_cancellation.cancelled() => { guarded.cancel(); commit.await }
            };
            if result.is_err() || publication.reset_cancellation.is_cancelled() {
                confirmed = false;
            }
        }
        drop(permit);
        confirmed
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Kind {
    Read,
    Screenshot,
    Wait,
    Action,
    Batch,
}

#[derive(Clone)]
struct Origin {
    kind: Kind,
    pid: i32,
    observation: Option<String>,
    capture: Option<String>,
}

#[derive(Default)]
pub(super) struct PublicationStage {
    origins: Vec<Origin>,
    output_failed: bool,
}

tokio::task_local! {
    static CURRENT: Arc<Mutex<PublicationStage>>;
}

pub(super) fn new_stage() -> Arc<Mutex<PublicationStage>> {
    Arc::new(Mutex::new(PublicationStage::default()))
}

pub(super) async fn scoped<F: Future>(stage: Arc<Mutex<PublicationStage>>, future: F) -> F::Output {
    CURRENT.scope(stage, future).await
}

fn push(origin: Origin) {
    let _ = CURRENT.try_with(|stage| {
        let mut stage = stage.lock().expect("MCP publication stage");
        if stage.origins.len() < 16 {
            stage.origins.push(origin);
        }
    });
}

pub(super) fn output_failed() {
    let _ =
        CURRENT.try_with(|stage| stage.lock().expect("MCP publication stage").output_failed = true);
}

fn identifier(value: &Value) -> Option<String> {
    let value = value.as_str()?;
    uuid::Uuid::parse_str(value).ok()?;
    Some(value.to_owned())
}

pub(super) fn stage_perception(name: &str, result: &PerceptionResult) {
    match name {
        "macos_screenshot" => {
            if let Some(image) = &result.screenshot {
                push(Origin {
                    kind: Kind::Screenshot,
                    pid: result.observation.app.pid,
                    observation: None,
                    capture: Some(image.capture_id.clone()),
                });
            }
        }
        "macos_observe" | "macos_find" | "macos_read_text" => {
            push(Origin {
                kind: Kind::Read,
                pid: result.observation.app.pid,
                observation: Some(result.observation.observation_id.clone()),
                capture: result
                    .screenshot
                    .as_ref()
                    .map(|image| image.capture_id.clone()),
            });
        }
        _ => {}
    }
}

pub(super) fn stage_wait(wait: &mcu_engine::CompatibilityWaitResult) {
    if wait.matched
        && let Some(observation) = &wait.observation
    {
        push(Origin {
            kind: Kind::Wait,
            pid: observation.app.pid,
            observation: Some(observation.observation_id.clone()),
            capture: None,
        });
    }
}

fn batch_image<'a>(data: &'a Value, observation: &str) -> Option<&'a Value> {
    let final_capture = &data["finalCapture"];
    if final_capture["observationId"].as_str() == Some(observation)
        && final_capture["screenshot"].is_object()
    {
        return Some(&final_capture["screenshot"]);
    }
    data["steps"].as_array()?.iter().rev().find_map(|step| {
        let capture = &step["capture"];
        (step["observationValid"] == true
            && capture["observationId"].as_str() == Some(observation)
            && capture["screenshot"].is_object())
        .then_some(&capture["screenshot"])
    })
}

pub(super) fn stage_response(response: &EngineResponse) {
    match response {
        EngineResponse::ActionContract(data) => {
            if data["requiresObservation"] == true
                || data["screenshot"]["error"].is_object()
                || data["screenshotError"].is_object()
            {
                return;
            }
            if let Some(observation) = identifier(&data["observationId"])
                && let Some(pid) = data["app"]["pid"]
                    .as_i64()
                    .and_then(|pid| i32::try_from(pid).ok())
                    .filter(|pid| *pid > 0)
            {
                push(Origin {
                    kind: Kind::Action,
                    pid,
                    observation: Some(observation),
                    capture: identifier(&data["screenshot"]["captureId"]),
                });
            }
        }
        EngineResponse::NativeBatch(data) if data["requiresObservation"] == false => {
            if let Some(observation) = identifier(&data["observationId"])
                && let Some(image) = batch_image(data, &observation)
                && let Some(capture) = identifier(&image["captureId"])
                && let Some(pid) = data["app"]["pid"]
                    .as_i64()
                    .and_then(|pid| i32::try_from(pid).ok())
                    .filter(|pid| *pid > 0)
            {
                push(Origin {
                    kind: Kind::Batch,
                    pid,
                    observation: Some(observation),
                    capture: Some(capture),
                });
            }
        }
        _ => {}
    }
}

fn tool_accepts(kind: Kind, tool: &str) -> bool {
    match kind {
        Kind::Read => ["macos_observe", "macos_find", "macos_read_text"].contains(&tool),
        Kind::Screenshot => tool == "macos_screenshot",
        Kind::Wait => tool == "macos_wait",
        Kind::Batch => tool == "macos_batch",
        Kind::Action => [
            "macos_click",
            "macos_type_text",
            "macos_press_key",
            "macos_scroll",
            "macos_drag",
            "macos_move",
            "macos_set_value",
            "macos_select_text",
            "macos_secondary_action",
            "macos_context_menu",
            "macos_scroll_to",
            "macos_menu",
        ]
        .contains(&tool),
    }
}

fn body_matches<'a>(origin: &Origin, data: &'a Value) -> Option<(Option<&'a Value>, bool)> {
    let screenshot = match origin.kind {
        Kind::Screenshot => {
            if data["captureId"].as_str() != origin.capture.as_deref() {
                return None;
            }
            return Some((Some(data), true));
        }
        Kind::Wait => {
            if data["matched"] != true
                || data["observation"]["observationId"].as_str() != origin.observation.as_deref()
            {
                return None;
            }
            return Some((None, false));
        }
        Kind::Batch => {
            if data["requiresObservation"] != false
                || data["observationId"].as_str() != origin.observation.as_deref()
            {
                return None;
            }
            batch_image(data, origin.observation.as_deref()?)?
        }
        Kind::Read | Kind::Action => {
            if data["observationId"].as_str() != origin.observation.as_deref()
                || data["requiresObservation"] == true
            {
                return None;
            }
            &data["screenshot"]
        }
    };
    if screenshot["error"].is_object() {
        return None;
    }
    match &origin.capture {
        Some(capture) if screenshot["captureId"].as_str() == Some(capture.as_str()) => {
            Some((Some(screenshot), true))
        }
        Some(_) => None,
        None if screenshot.is_null() => Some((None, false)),
        None => None,
    }
}

#[derive(Clone)]
pub(super) struct Pending {
    origin: Origin,
    image_ordinal: Option<usize>,
    observation_text: Vec<usize>,
    capture_text: Vec<usize>,
}

fn block_value(block: &ContentBlock) -> Value {
    serde_json::to_value(block).unwrap_or(Value::Null)
}

fn output_data(result: &CallToolResult) -> Option<(Value, bool)> {
    if let Some(value) = &result.structured_content
        && value["data"].is_object()
    {
        return Some((value["data"].clone(), value["ok"] == true));
    }
    result.content.iter().find_map(|block| {
        let value = block_value(block);
        let text = value["text"].as_str()?;
        let parsed: Value = serde_json::from_str(text).ok()?;
        parsed["data"]
            .is_object()
            .then(|| (parsed["data"].clone(), parsed["ok"] == true))
    })
}

fn data_exposes(origin: &Origin, data: &Value, id: &str, capture: bool) -> bool {
    let value = if capture {
        match origin.kind {
            Kind::Screenshot => &data["captureId"],
            Kind::Batch => batch_image(data, origin.observation.as_deref().unwrap_or(""))
                .map(|image| &image["captureId"])
                .unwrap_or(&Value::Null),
            _ => &data["screenshot"]["captureId"],
        }
    } else if origin.kind == Kind::Wait {
        &data["observation"]["observationId"]
    } else {
        &data["observationId"]
    };
    value.as_str() == Some(id)
}

fn text_exposes(origin: &Origin, text: &str, id: &str, capture: bool) -> bool {
    if let Ok(value) = serde_json::from_str::<Value>(text)
        && data_exposes(origin, &value["data"], id, capture)
    {
        return true;
    }
    !capture
        && matches!(origin.kind, Kind::Read | Kind::Wait)
        && text.contains(&format!(
            "pid {}) observationId={id}: one action within ",
            origin.pid
        ))
}

pub(super) fn pending(
    tool: &str,
    result: &CallToolResult,
    stage: &Arc<Mutex<PublicationStage>>,
) -> Option<Pending> {
    let stage = stage.lock().expect("MCP publication stage");
    if stage.output_failed {
        return None;
    }
    let (data, ok) = output_data(result)?;
    let original_images = result
        .content
        .iter()
        .filter(|block| block_value(block)["type"] == "image")
        .count();
    for origin in stage
        .origins
        .iter()
        .rev()
        .filter(|origin| tool_accepts(origin.kind, tool))
    {
        let stopped_batch = origin.kind == Kind::Batch && data["status"] == "stopped";
        if (!ok || result.is_error == Some(true)) && !stopped_batch {
            continue;
        }
        let Some((image, image_required)) = body_matches(origin, &data) else {
            continue;
        };
        let image_ordinal = if image_required {
            let ordinal = image
                .and_then(|value| value["imageIndex"].as_u64())
                .and_then(|v| usize::try_from(v).ok())
                .or_else(|| (original_images == 1).then_some(0))?;
            if ordinal >= original_images {
                return None;
            }
            Some(ordinal)
        } else {
            None
        };
        let text_sources = |id: &str, capture: bool| {
            result
                .content
                .iter()
                .enumerate()
                .filter_map(|(index, block)| {
                    let value = block_value(block);
                    value["text"]
                        .as_str()
                        .filter(|text| text_exposes(origin, text, id, capture))
                        .map(|_| index)
                })
                .collect::<Vec<_>>()
        };
        return Some(Pending {
            observation_text: origin
                .observation
                .as_deref()
                .map(|id| text_sources(id, false))
                .unwrap_or_default(),
            capture_text: origin
                .capture
                .as_deref()
                .map(|id| text_sources(id, true))
                .unwrap_or_default(),
            origin: origin.clone(),
            image_ordinal,
        });
    }
    None
}

fn exposed_in_structure(result: &CallToolResult, origin: &Origin, id: &str, capture: bool) -> bool {
    let Some(data) = result
        .structured_content
        .as_ref()
        .and_then(|value| value.get("data"))
    else {
        return false;
    };
    data_exposes(origin, data, id, capture)
}

pub(super) fn exposed(
    pending: &Pending,
    result: &CallToolResult,
    delivery: &ShapeDelivery,
    shape: &ResultShape,
) -> Option<String> {
    if let Some(ordinal) = pending.image_ordinal
        && !shape.image_available(result, delivery, ordinal)
    {
        return None;
    }
    let shown = |id: &str, sources: &[usize], capture: bool| {
        exposed_in_structure(result, &pending.origin, id, capture)
            || sources
                .iter()
                .any(|index| shape.text_available(result, delivery, *index))
    };
    if let Some(id) = pending.origin.capture.as_deref()
        && shown(id, &pending.capture_text, true)
    {
        return Some(id.into());
    }
    pending
        .origin
        .observation
        .as_deref()
        .filter(|id| shown(id, &pending.observation_text, false))
        .map(str::to_owned)
}

pub(super) fn publication_unconfirmed(result: &mut CallToolResult, notice_reserved: bool) {
    fn annotate(value: &mut Value) {
        if let Some(data) = value.get_mut("data").and_then(Value::as_object_mut) {
            data.insert("requiresObservation".into(), Value::Bool(true));
            data.insert(
                "observationPublication".into(),
                serde_json::json!({"status":"unconfirmed","replay":false}),
            );
        }
    }
    if let Some(value) = result.structured_content.as_mut() {
        annotate(value);
    }
    if notice_reserved {
        result.content.push(ContentBlock::text(PUBLICATION_NOTICE));
    }
}
