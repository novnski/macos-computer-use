use crate::{BrowserControl, BrowserError, BrowserSession, session::Binding};
use base64::{Engine as _, engine::general_purpose::STANDARD};
use serde_json::{Value, json};
impl BrowserSession {
    pub(crate) async fn finish_service(
        &self,
        binding: &Binding,
        operation: &str,
        mut data: Value,
        control: BrowserControl,
    ) -> Result<Value, BrowserError> {
        if operation == "download_poll" && data["pending"] == true {
            return Ok(data);
        }
        let started = std::time::Instant::now();
        let deadline = control.deadline;
        let until = started + deadline;
        let budget = || {
            if control.cancellation.is_cancelled() {
                return Err(BrowserError::Uncertain(
                    "browser service canceled after dispatch".into(),
                ));
            }
            let remaining = deadline.saturating_sub(started.elapsed());
            if remaining.is_zero() {
                return Err(BrowserError::Uncertain(
                    "browser service deadline after dispatch".into(),
                ));
            }
            Ok(BrowserControl {
                deadline: remaining,
                cancellation: control.cancellation.clone(),
            })
        };
        if operation == "recording_stop" {
            let count = data["frames"]
                .as_u64()
                .filter(|n| *n > 0 && *n <= 3000)
                .ok_or_else(crate::artifact::error)?;
            let id = data["id"]
                .as_str()
                .ok_or_else(crate::artifact::error)?
                .to_owned();
            let mut frames = Vec::new();
            let mut bytes = 0usize;
            for index in 0..count {
                let reply = self
                    .rpc(
                        binding,
                        "recording_frame",
                        json!({"id":id,"index":index})
                            .as_object()
                            .expect("object")
                            .clone(),
                        budget()?,
                    )
                    .await?;
                let image = crate::image::redact(reply["image"].clone())?;
                bytes += image.png.len();
                if bytes > 64 * 1024 * 1024 || reply["eof"] != (index + 1 == count) {
                    return Err(crate::artifact::error());
                }
                let captured = reply["capturedMs"]
                    .as_f64()
                    .filter(|n| n.is_finite() && *n >= 0.0)
                    .ok_or_else(crate::artifact::error)?;
                let pixel_ratio = reply["image"]["pixelRatio"]
                    .as_f64()
                    .filter(|r| r.is_finite() && *r > 0.0 && *r <= 8.0)
                    .ok_or_else(crate::artifact::error)?;
                frames.push(crate::gif::Frame {
                    captured,
                    image,
                    pixel_ratio,
                });
            }
            budget()?;
            let cancellation = control.cancellation.clone();
            let saved = tokio::task::spawn_blocking(move || {
                crate::gif::encode(frames, data, cancellation, until)
            })
            .await
            .map_err(|_| crate::artifact::error())??;
            let _ = self
                .rpc(
                    binding,
                    "recording_discard",
                    json!({"id":id}).as_object().expect("object").clone(),
                    BrowserControl {
                        deadline: std::time::Duration::from_secs(5),
                        ..BrowserControl::default()
                    },
                )
                .await;
            return Ok(saved);
        }
        if let Some(id) = data["stream"].as_str().map(str::to_owned) {
            let max = if operation == "trace_stop" {
                256 * 1024 * 1024
            } else {
                64 * 1024 * 1024
            };
            let expected = data["bytes"]
                .as_u64()
                .filter(|n| *n <= max as u64)
                .ok_or_else(crate::artifact::error)?;
            let mut bytes = Vec::new();
            let mut done = false;
            for _ in 0..2048 {
                let part = self
                    .rpc(
                        binding,
                        "service_read",
                        json!({"id":id}).as_object().expect("object").clone(),
                        budget()?,
                    )
                    .await?;
                let chunk = part["data"]
                    .as_str()
                    .filter(|s| s.len() <= 400_000)
                    .ok_or_else(crate::artifact::error)?;
                let chunk = STANDARD
                    .decode(chunk)
                    .map_err(|_| crate::artifact::error())?;
                if bytes.len() + chunk.len() > max {
                    return Err(crate::artifact::error());
                }
                bytes.extend(chunk);
                if part["eof"] == true {
                    done = true;
                    break;
                }
            }
            if !done || bytes.len() as u64 != expected {
                return Err(crate::artifact::error());
            }
            budget()?;
            data.as_object_mut()
                .ok_or_else(crate::artifact::error)?
                .remove("stream");
            if operation == "trace_stop" {
                let cancellation = control.cancellation.clone();
                return tokio::task::spawn_blocking(move || {
                    crate::artifact::save_controlled(
                        "traces",
                        "trace.json",
                        &bytes,
                        &data,
                        &cancellation,
                        until,
                    )
                })
                .await
                .map_err(|_| crate::artifact::error())?;
            }
            let filename = data["filename"]
                .as_str()
                .unwrap_or("download")
                .chars()
                .filter(|c| !c.is_control() && !"/\\:".contains(*c))
                .take(180)
                .collect::<String>();
            let filename = if filename.is_empty() || filename == "." || filename == ".." {
                "download".into()
            } else {
                filename
            };
            data["delivery"] = json!("delivered_unverified");
            let cancellation = control.cancellation.clone();
            let value = tokio::task::spawn_blocking(move || {
                crate::artifact::save_controlled(
                    "downloads",
                    &filename,
                    &bytes,
                    &data,
                    &cancellation,
                    until,
                )
            })
            .await
            .map_err(|_| crate::artifact::error())??;
            return self.remember_download(binding, value);
        }
        // Older protocol-4 extension replies can contain bounded inline download chunks.
        if operation == "download" {
            let cancellation = control.cancellation.clone();
            let value = tokio::task::spawn_blocking(move || {
                crate::download::save(data, cancellation, until)
            })
            .await
            .map_err(|_| crate::artifact::error())??;
            return self.remember_download(binding, value);
        }
        Err(crate::artifact::error())
    }
}

pub(crate) fn supported_operation(operation: &str) -> bool {
    matches!(
        operation,
        "action_poll"
            | "user_tabs"
            | "upload_discard"
            | "sensitive_site"
            | "upload_stage"
            | "snapshot_export"
            | "download_arm"
            | "download_poll"
            | "download_cancel"
            | "download_artifact"
            | "binding"
            | "browser_surface"
            | "locator"
            | "evaluate"
            | "input"
            | "events"
            | "route"
            | "cdp"
            | "frame_tree"
            | "trace_start"
            | "trace_stop"
            | "trace_status"
            | "network_start"
            | "network_summary"
            | "network_stop"
            | "recording_start"
            | "recording_stop"
            | "recording_status"
            | "recording_frame"
            | "recording_discard"
            | "service_read"
            | "download_media"
            | "content_export"
            | "clipboard_read_items"
            | "clipboard_write_items"
            | "list_tabs"
            | "name_session"
            | "new_tab"
            | "info"
            | "mark"
            | "close"
            | "goto"
            | "reload"
            | "back"
            | "forward"
            | "query"
            | "keypress"
            | "download"
            | "clipboard_read"
            | "clipboard_write"
            | "history"
            | "snapshot"
            | "click"
            | "fill"
            | "type"
            | "select"
            | "check"
            | "uncheck"
            | "scroll"
            | "dialog"
            | "resolve_dialog"
            | "logs"
    )
}
