use super::{
    MigrationServer,
    production::{success, text},
    production_errors::{PublicError, PublicResult},
};
use mcu_engine::{EngineResponse, PerceptionImage};
use rmcp::model::{CallToolResult, ContentBlock};
use serde_json::{Value, json};
use tokio_util::sync::CancellationToken;

fn image_options(args: &Value, flat_format: bool) -> Value {
    let mut image = args.get("image").cloned().unwrap_or_else(|| json!({}));
    for key in ["scale", "maxLongEdge", "maxPixels", "format", "quality"] {
        if key == "format" && !flat_format {
            continue;
        }
        if let Some(value) = args.get(key) {
            image[key] = value.clone();
        }
    }
    image
}

fn observation_image_text(image: &PerceptionImage) -> String {
    if image.authority_mode == mcu_engine::ObservationAuthorityMode::RetainedElementsOnly {
        return format!(
            "screenshot window {}: {}x{}; read-only image, retained semantic elements only; coordinates and paths disabled",
            image.window_id, image.pixel_width, image.pixel_height
        );
    }
    format!(
        "screenshot window {}: {}x{} {} from {}x{}; screen x = {} + px / {}, y = {} + py / {}",
        image.window_id,
        image.pixel_width,
        image.pixel_height,
        image.mime_type,
        image.source_pixel_width,
        image.source_pixel_height,
        super::rounded(image.bounds.x),
        image.pixels_per_point,
        super::rounded(image.bounds.y),
        image.pixels_per_point_y,
    )
}

/// One line: the AX quality level, the route and the metrics behind them.
fn ax_quality_line(quality: &Value) -> String {
    let route = quality["route"].as_str().unwrap_or("ax");
    let advice = match route {
        "ax" => "use element ids",
        "marks" => "use macos_observe marks (or text 'ocr')",
        _ => "use screenshot, zoom and coordinates",
    };
    let percent = |key: &str| (quality[key].as_f64().unwrap_or(0.0) * 100.0).round() as i64;
    format!(
        "axQuality {} → {route} ({advice}): {}/{} labeled controls, {} text, coverage {}%, opaque {}%{}{}",
        quality["level"].as_str().unwrap_or("?"),
        quality["labeled"],
        quality["interactive"],
        quality["text"],
        percent("coverage"),
        percent("opaque"),
        quality["marksWhereAXIsBlind"]
            .as_u64()
            .map(|found| format!(", {found} marks where AX is blind"))
            .unwrap_or_default(),
        if quality["truncated"] == true {
            ", truncated"
        } else {
            ""
        },
    )
}

/// The mark list: one line per mark; ids are usable as macos_click markId.
fn observation_marks_text(marks: &mcu_engine::MarksResult) -> String {
    let flags = format!(
        "{}{}",
        if marks.truncated {
            format!(", {} found, truncated", marks.total)
        } else {
            String::new()
        },
        if marks.blank_capture {
            ", blank capture"
        } else {
            ""
        },
    );
    let mut lines = vec![format!(
        "marks ({}{flags}; text {}; image badge n = markId m<n>; macos_click markId):",
        marks.count, marks.text_level,
    )];
    for mark in &marks.items {
        let mut line = format!("[{}] {}", mark.id, mark.kind);
        if !mark.label.is_empty() {
            line += &format!(" {}", Value::from(mark.label.as_str()));
        }
        if let Some(near) = &mark.near {
            line += &format!(" near={}", Value::from(near.as_str()));
        }
        line += &format!(
            " @{},{} {}x{} {}",
            super::rounded(mark.bounds.x),
            super::rounded(mark.bounds.y),
            super::rounded(mark.bounds.width),
            super::rounded(mark.bounds.height),
            mark.sources.join("+"),
        );
        if let Some(element) = &mark.element_id {
            line += &format!(" element={element}");
        }
        lines.push(line);
    }
    if let Some(reason) = &marks.text_level_reason {
        lines.push(format!("[{reason}]"));
    }
    if let Some(distraction) = &marks.possible_distraction {
        let ids = distraction["markIds"]
            .as_array()
            .map(|ids| {
                ids.iter()
                    .filter_map(Value::as_str)
                    .collect::<Vec<_>>()
                    .join(", ")
            })
            .unwrap_or_default();
        lines.push(format!(
            "[{} Marks: {ids}]",
            distraction["note"].as_str().unwrap_or("")
        ));
    }
    lines.join("\n")
}

fn observation_ocr_text(ocr: &mcu_engine::OcrResult) -> String {
    let flags = format!(
        "{}{}",
        if ocr.truncated { ", truncated" } else { "" },
        if ocr.blank_capture {
            ", blank capture"
        } else {
            ""
        },
    );
    let mut lines = vec![format!(
        "OCR {} ({} lines{}; screen points; ids are macos_click textIds):",
        ocr.level,
        ocr.lines.len(),
        flags,
    )];
    for line in &ocr.lines {
        let bounds = line.bounds;
        lines.push(format!(
            "[{}] @{},{} {}x{} {} {}",
            line.id,
            super::rounded(bounds.x),
            super::rounded(bounds.y),
            super::rounded(bounds.width),
            super::rounded(bounds.height),
            line.confidence,
            super::quoted(&line.text),
        ));
        for word in &line.words {
            let bounds = word.bounds;
            lines.push(format!(
                "  [{}] @{},{} {}x{} {}",
                word.id,
                super::rounded(bounds.x),
                super::rounded(bounds.y),
                super::rounded(bounds.width),
                super::rounded(bounds.height),
                super::quoted(&word.text),
            ));
        }
    }
    if ocr.structure.is_some() {
        lines.push("[Document structure: use format json.]".into());
    }
    lines.join("\n")
}

impl MigrationServer {
    pub(super) async fn production_perception(
        &self,
        name: &str,
        args: Value,
        cancellation: CancellationToken,
    ) -> PublicResult<CallToolResult> {
        if name == "macos_zoom" {
            let response = self.public_request("zoom",json!({"region":args["region"],"imageRegion":args["imageRegion"],"windowId":args["windowId"],"image":image_options(&args,true)}),cancellation.clone()).await?;
            return match response {
                EngineResponse::Image(image) => {
                    self.native_image_result(image, cancellation.clone()).await
                }
                _ => Err(PublicError::invalid("mismatched image response")),
            };
        }
        if name == "macos_screenshot" && args.get("displayId").is_some() {
            if args.get("app").is_some() {
                return Err(PublicError::invalid("supply exactly one app or displayId"));
            }
            let response = self.public_request("perceive_display",json!({"capture":{"displayId":args["displayId"],"apps":args["apps"]},"image":image_options(&args,true)}),cancellation.clone()).await?;
            return match response {
                EngineResponse::Image(image) => {
                    self.native_image_result(image, cancellation.clone()).await
                }
                _ => Err(PublicError::invalid("mismatched display image response")),
            };
        }
        if args.get("apps").is_some() {
            return Err(PublicError::invalid("apps requires displayId"));
        }
        let app = text(&args, "app")?;
        let find = name == "macos_find";
        let query = if find {
            let mut fields = serde_json::Map::new();
            for key in ["role", "title", "value", "text", "interactive", "limit"] {
                if let Some(value) = args.get(key) {
                    fields.insert(key.to_owned(), value.clone());
                }
            }
            let query: mcu_engine::SearchQuery = serde_json::from_value(Value::Object(fields))
                .map_err(|error| PublicError::invalid(error.to_string()))?;
            query
                .validate()
                .map_err(|error| PublicError::invalid(error.to_string()))?;
            Some(query)
        } else {
            None
        };
        let native_search = if find {
            match self
                .public_request("health", json!({}), cancellation.clone())
                .await?
            {
                EngineResponse::Health(health) => health.native_search_projection,
                _ => {
                    return Err(PublicError::invalid(
                        "mismatched engine capability response",
                    ));
                }
            }
        } else {
            false
        };
        let mut observe = mcu_engine::ObserveOptions::bounded(
            super::app_target(app.to_owned()),
            if find {
                2000
            } else {
                args["limit"].as_u64().unwrap_or(500) as usize
            },
            if find {
                30
            } else {
                args["depth"].as_u64().unwrap_or(14) as usize
            },
        );
        observe.include_blockers = args["includeBlockers"] == true;
        observe.include_menu_bar = args["includeMenuBar"] == true;
        observe.window_id = args["windowId"]
            .as_u64()
            .and_then(|value| u32::try_from(value).ok());
        let ocr = if name == "macos_read_text" {
            let mut options = args.clone();
            for key in ["app", "windowId", "includeElements"] {
                options.as_object_mut().unwrap().remove(key);
            }
            options
        } else if name == "macos_observe" && args["text"] == "ocr" {
            args.get("ocr").cloned().unwrap_or_else(|| json!({}))
        } else {
            Value::Null
        };
        let marks = match args.get("marks") {
            Some(Value::Bool(true)) => json!({}),
            Some(value) if value.is_object() => value.clone(),
            _ => Value::Null,
        };
        let with_image =
            name == "macos_screenshot" || args["includeScreenshot"] == true || !marks.is_null();
        // Only this tool can present a tree without its image (`screenshotSkipped` below). The
        // engine still limits the wait to a paired read with no window, OCR or marks.
        let allow_missing = name == "macos_observe" && args["includeScreenshot"] == true;
        let mut request = json!({"observe":observe,"windowId":args["windowId"],"image":image_options(&args,name=="macos_screenshot"),"text":ocr,"marks":marks,"includeScreenshot":with_image,"captureAuthority":name=="macos_screenshot","allowMissingScreenshot":allow_missing});
        if native_search {
            request["search"] = serde_json::to_value(&query).expect("search query serializes");
        }
        let response = self
            .public_request("perceive", request, cancellation.clone())
            .await?;
        let EngineResponse::Perception(mut perception) = response else {
            return Err(PublicError::invalid("mismatched perception response"));
        };
        super::production_publication::stage_perception(name, &perception);
        if name == "macos_screenshot" {
            let image = perception
                .screenshot
                .ok_or_else(|| PublicError::invalid("capture returned no image"))?;
            return self.native_image_result(image, cancellation.clone()).await;
        }
        let mut result = if find {
            let query = query.as_ref().expect("find has a validated query");
            let counts = match (native_search, perception.search.take()) {
                (true, Some(counts))
                    if counts.valid_for(&perception.observation.elements, query) =>
                {
                    counts
                }
                (false, None) => query.project(&mut perception.observation.elements),
                _ => {
                    return Err(PublicError::invalid(
                        "mismatched native search projection response",
                    ));
                }
            };
            let mut observation =
                serde_json::to_value(super::PresentedObservation::from(perception.observation))
                    .expect("observation serializes");
            let elements = observation
                .as_object_mut()
                .unwrap()
                .remove("elements")
                .expect("presented observation has elements");
            observation["searched"] = json!(counts.searched);
            observation["total"] = json!(counts.total);
            observation["matches"] = elements;
            let mut result = success(observation.clone());
            if args["format"] != "json" {
                let rows = observation["matches"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .filter_map(super::production_observations::presented)
                    .map(|row| super::element_line(&row, 0))
                    .collect::<Vec<_>>()
                    .join("\n");
                result.content = vec![ContentBlock::text(format!(
                    "{} ({}, pid {}) observationId={}: one action within {} s\n{} of {} matches in {} elements:\n{}",
                    observation["app"]["name"].as_str().unwrap_or("App"),
                    observation["app"]["bundleId"].as_str().unwrap_or(""),
                    observation["app"]["pid"],
                    observation["observationId"].as_str().unwrap_or(""),
                    observation["expiresInSeconds"],
                    observation["matches"].as_array().unwrap().len(),
                    counts.total,
                    counts.searched,
                    rows
                ))];
            }
            result
        } else if name == "macos_read_text" {
            let mut data =
                serde_json::to_value(super::PresentedObservation::from(perception.observation))
                    .expect("observation serializes");
            if args["includeElements"] != true {
                data.as_object_mut().unwrap().remove("elements");
            }
            success(data)
        } else {
            super::present_observation(
                perception.observation,
                if args["format"] == "json" {
                    super::RustObserveFormat::Json
                } else {
                    super::RustObserveFormat::Text
                },
                if args["filter"] == "interactive" {
                    super::RustObserveFilter::Interactive
                } else {
                    super::RustObserveFilter::All
                },
                args["includeBlockers"] == true,
            )
        };
        let mut summarized_extras = false;
        if name == "macos_observe" && args["format"] != "json" {
            let summaries = [
                perception.screenshot.as_ref().map(observation_image_text),
                perception.ocr.as_ref().map(observation_ocr_text),
                perception.marks.as_ref().map(observation_marks_text),
                perception.ax_quality.as_ref().map(ax_quality_line),
                perception.screenshot_skipped.as_ref().map(|skipped| {
                    format!(
                        "[No screenshot: {}. This observation is the tree alone; take macos_screenshot for pixels.]",
                        skipped.code
                    )
                }),
            ]
            .into_iter()
            .flatten()
            .collect::<Vec<_>>();
            if !summaries.is_empty()
                && let Some(first) = result.content.first_mut()
            {
                let value = serde_json::to_value(&*first).unwrap_or_default();
                if let Some(text) = value["text"].as_str() {
                    *first = ContentBlock::text(format!("{text}\n{}", summaries.join("\n")));
                    summarized_extras = true;
                }
            }
        }
        let mut extras = json!({});
        if let Some(quality) = perception.ax_quality {
            extras["axQuality"] = quality;
        }
        if let Some(skipped) = perception.screenshot_skipped {
            extras["screenshotSkipped"] = serde_json::to_value(skipped).unwrap();
        }
        if let Some(coherence) = perception.coherence {
            extras["coherence"] = coherence;
        }
        if let Some(attempts) = perception.capture_attempts {
            extras["captureAttempts"] = json!(attempts);
        }
        if let Some(ocr) = perception.ocr {
            extras["ocr"] = serde_json::to_value(ocr).unwrap();
        }
        if let Some(marks) = perception.marks {
            extras["marks"] = serde_json::to_value(marks).unwrap();
        }
        if let Some(image) = perception.screenshot {
            let image = self
                .resolved_native_image(image, cancellation.clone())
                .await?;
            extras["screenshot"] = image.metadata.clone();
            let name = self
                .client_label
                .lock()
                .expect("client label")
                .clone()
                .unwrap_or_default();
            let block = self
                .result_shape
                .binary_image(&name, &image, result.content.len())
                .map_err(|error| PublicError {
                    code: error.code.into(),
                    message: error.message,
                    details: json!({"delivery":"not_delivered"}),
                })?;
            result.content.push(block);
        }

        if let Some(output) = &mut result.structured_content
            && let Some(data) = output["data"].as_object_mut()
        {
            data.extend(extras.as_object().unwrap().clone());
        }
        let mut content_extras = extras;
        if summarized_extras {
            content_extras.as_object_mut().unwrap().remove("ocr");
            content_extras.as_object_mut().unwrap().remove("marks");
            content_extras.as_object_mut().unwrap().remove("axQuality");
            content_extras.as_object_mut().unwrap().remove("screenshot");
            content_extras
                .as_object_mut()
                .unwrap()
                .remove("screenshotSkipped");
            // Structured data only: the text answer does not grow with the pairing evidence.
            content_extras.as_object_mut().unwrap().remove("coherence");
            content_extras
                .as_object_mut()
                .unwrap()
                .remove("captureAttempts");
        }
        if !content_extras.as_object().unwrap().is_empty() {
            let mut merged = false;
            if let Some(first) = result.content.first_mut() {
                let item = serde_json::to_value(&*first).unwrap_or_default();
                if let Some(mut text) = item["text"]
                    .as_str()
                    .and_then(|text| serde_json::from_str::<Value>(text).ok())
                    && let Some(data) = text["data"].as_object_mut()
                {
                    data.extend(content_extras.as_object().unwrap().clone());
                    *first = ContentBlock::text(text.to_string());
                    merged = true;
                }
            }
            if !merged {
                result
                    .content
                    .push(ContentBlock::text(content_extras.to_string()));
            }
        }
        Ok(result)
    }
}

include!("capture_artifact_adapter_check.inc.rs");

include!("production_native_image.inc.rs");

include!("production_artifact_result.inc.rs");
