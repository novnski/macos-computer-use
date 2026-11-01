// Document structure is inferred from real Vision text geometry and observed native grid lines.
// It is deliberately identified as Rust layout analysis, never Apple's Swift document model.
fn document_layout(
    image: &CGImage,
    capture: &ScreenCapture,
    crop: ElementFrame,
    lines: &[OcrLine],
    control: &RequestControl,
) -> Result<serde_json::Value, EngineError> {
    let mut heights = lines
        .iter()
        .map(|line| line.bounds.height)
        .filter(|height| height.is_finite() && *height > 0.0)
        .collect::<Vec<_>>();
    heights.sort_by(f64::total_cmp);
    let median = heights.get(heights.len() / 2).copied().unwrap_or(12.0);
    let mut words = Vec::new();
    for line in lines {
        if line.words.is_empty() {
            words.push(DocumentWord {
                text: line.text.clone(),
                bounds: line.bounds,
                line_id: line.id.clone(),
                confidence: line.confidence,
            });
        } else {
            for word in &line.words {
                words.push(DocumentWord {
                    text: word.text.clone(),
                    bounds: word.bounds,
                    line_id: line.id.clone(),
                    confidence: line.confidence,
                });
            }
        }
    }
    let (segments, grid_budget) = doc_grid_segments(image, capture, crop, median, control)?;
    let (tables, table_regions, mut ambiguities, table_budget) = doc_tables(&segments, &words);
    let mut remaining = lines
        .iter()
        .filter(|line| {
            !table_regions
                .iter()
                .any(|region| doc_contains(*region, line.bounds))
        })
        .collect::<Vec<_>>();
    remaining.sort_by(|a, b| {
        a.bounds
            .y
            .total_cmp(&b.bounds.y)
            .then_with(|| a.bounds.x.total_cmp(&b.bounds.x))
    });
    let (paragraphs, lists, layout_budget) = doc_group_lines(remaining, median, control)?;
    let truncated = grid_budget || table_budget || layout_budget;
    if grid_budget || table_budget {
        ambiguities.push(
            serde_json::json!({"reason":"document_structure_budget_exhausted","confidence":0.0}),
        );
    }
    let mut result = serde_json::json!({"available":true,"engine":"rust_vision_layout","documents":if lines.is_empty(){0}else{1},"paragraphs":paragraphs,"lists":lists,"tables":tables,"truncated":truncated,"ambiguousRegions":ambiguities,"evidence":{"recognition":"VNRecognizeTextRequest","gridSource":"same_full_density_privacy_masked_capture","segments":segments.len()},"confidenceKind":"geometric_heuristic_not_calibrated_probability","interpretation":"Paragraph/list grouping and cell layout are geometric inferences; transcript text comes only from native OCR"});
    if let Some(title) = lines
        .iter()
        .filter(|line| line.bounds.height >= median * 1.4)
        .min_by(|a, b| a.bounds.y.total_cmp(&b.bounds.y))
    {
        let area = crate::perception_state::screen_rect(
            capture.frame,
            capture.pixel_width,
            capture.pixel_height,
            crop,
        );
        if title.bounds.y < area.y + area.height * 0.25
            && !table_regions
                .iter()
                .any(|table| doc_contains(*table, title.bounds))
        {
            result["title"] = serde_json::json!({"text":title.text,"bounds":title.bounds,"lineIds":[title.id],"confidence":title.confidence,"evidence":"prominent_recognized_text_near_top"});
        }
    }
    Ok(result)
}

struct DocumentLane<'a> {
    anchor_x: f64,
    paragraph: Vec<&'a OcrLine>,
    list_items: Vec<serde_json::Value>,
}

fn doc_group_lines<'a>(
    lines: Vec<&'a OcrLine>,
    median: f64,
    control: &RequestControl,
) -> Result<(Vec<serde_json::Value>, Vec<serde_json::Value>, bool), EngineError> {
    // The input is already capped at 2,000 OCR lines. At most one lane is created per line;
    // independent horizontal lanes keep a neighboring column from closing the current group.
    let mut lanes: Vec<DocumentLane<'a>> = Vec::new();
    let mut paragraph_groups: Vec<Vec<&'a OcrLine>> = Vec::new();
    let mut list_groups: Vec<Vec<serde_json::Value>> = Vec::new();
    let mut item_count = 0;
    let mut truncated = false;
    for line in lines {
        control.check_before_dispatch()?;
        let marker = doc_list_marker(&line.text);
        let existing = lanes.iter().enumerate().filter_map(|(index, lane)| {
            let tolerance = if marker.is_some() || !lane.list_items.is_empty() { median * 2.0 } else { median * 1.25 };
            let distance = (line.bounds.x - lane.anchor_x).abs();
            (distance <= tolerance).then_some((index, distance))
        }).min_by(|a, b| a.1.total_cmp(&b.1).then_with(|| a.0.cmp(&b.0)))
          .map(|(index, _)| index);
        let lane_index = match existing {
            Some(index) => index,
            None => {
                lanes.push(DocumentLane { anchor_x: line.bounds.x, paragraph: Vec::new(), list_items: Vec::new() });
                lanes.len() - 1
            }
        };
        let lane = &mut lanes[lane_index];
        if let Some((marker, text, kind)) = marker {
            if !lane.paragraph.is_empty() {
                paragraph_groups.push(std::mem::take(&mut lane.paragraph));
            }
            if item_count >= 300 {
                truncated = true;
                continue;
            }
            if let Some(previous) = lane.list_items.last().and_then(|value| {
                serde_json::from_value::<ElementFrame>(value["bounds"].clone()).ok()
            }) {
                let gap = line.bounds.y - previous.y - previous.height;
                if gap > median * 2.5 || (line.bounds.x - previous.x).abs() > median * 2.0 {
                    list_groups.push(std::mem::take(&mut lane.list_items));
                }
            }
            lane.list_items.push(serde_json::json!({"marker":marker,"markerType":kind,"text":text,"bounds":line.bounds,"lineIds":[line.id],"confidence":line.confidence,"evidence":"recognized_explicit_list_marker"}));
            lane.anchor_x = line.bounds.x;
            item_count += 1;
            continue;
        }
        if !lane.list_items.is_empty() {
            list_groups.push(std::mem::take(&mut lane.list_items));
        }
        if let Some(previous) = lane.paragraph.last() {
            let gap = line.bounds.y - previous.bounds.y - previous.bounds.height;
            let aligned = (line.bounds.x - lane.paragraph[0].bounds.x).abs() <= median * 1.25;
            let compatible = (line.bounds.height - previous.bounds.height).abs() <= median * 0.5;
            if gap < -median * 0.25 || gap > median * 1.3 || !aligned || !compatible {
                paragraph_groups.push(std::mem::take(&mut lane.paragraph));
            }
        }
        if lane.paragraph.is_empty() {
            lane.anchor_x = line.bounds.x;
        }
        lane.paragraph.push(line);
    }
    for mut lane in lanes {
        if !lane.paragraph.is_empty() { paragraph_groups.push(lane.paragraph); }
        if !lane.list_items.is_empty() { list_groups.push(std::mem::take(&mut lane.list_items)); }
    }
    // Sorting before the output cap preserves top-to-bottom order across active lanes.
    paragraph_groups.sort_by(|a, b| a[0].bounds.y.total_cmp(&b[0].bounds.y)
        .then_with(|| a[0].bounds.x.total_cmp(&b[0].bounds.x)));
    list_groups.sort_by(|a, b| {
        let coordinate = |items: &[serde_json::Value], key: &str| items[0]["bounds"][key].as_f64().unwrap_or(0.0);
        coordinate(a, "y").total_cmp(&coordinate(b, "y")).then_with(|| coordinate(a, "x").total_cmp(&coordinate(b, "x")))
    });
    if paragraph_groups.len() > 200 {
        paragraph_groups.truncate(200);
        truncated = true;
    }
    let paragraphs = paragraph_groups.iter().map(|group| doc_paragraph(group)).collect();
    let lists = list_groups.into_iter().map(doc_list).collect();
    Ok((paragraphs, lists, truncated))
}

fn doc_bounds(values: impl Iterator<Item = ElementFrame>) -> ElementFrame {
    let mut area = None;
    for value in values {
        area = Some(if let Some(previous) = area {
            let previous: ElementFrame = previous;
            let x = previous.x.min(value.x);
            let y = previous.y.min(value.y);
            ElementFrame {
                x,
                y,
                width: (previous.x + previous.width).max(value.x + value.width) - x,
                height: (previous.y + previous.height).max(value.y + value.height) - y,
            }
        } else {
            value
        });
    }
    area.unwrap_or(ElementFrame {
        x: 0.0,
        y: 0.0,
        width: 0.0,
        height: 0.0,
    })
}
fn doc_paragraph(lines: &[&OcrLine]) -> serde_json::Value {
    let confidence =
        lines.iter().map(|line| line.confidence).sum::<f64>() / lines.len().max(1) as f64;
    serde_json::json!({"text":lines.iter().map(|line|line.text.as_str()).collect::<Vec<_>>().join(" "),"bounds":doc_bounds(lines.iter().map(|line|line.bounds)),"lineIds":lines.iter().map(|line|line.id.as_str()).collect::<Vec<_>>(),"confidence":confidence,"evidence":"aligned_native_ocr_lines"})
}
fn doc_list(items: Vec<serde_json::Value>) -> serde_json::Value {
    let bounds =
        doc_bounds(items.iter().filter_map(|item| {
            serde_json::from_value::<ElementFrame>(item["bounds"].clone()).ok()
        }));
    serde_json::json!({"bounds":bounds,"items":items})
}
fn doc_list_marker(text: &str) -> Option<(String, String, &'static str)> {
    let text = text.trim();
    let (prefix, content) = text.split_once(char::is_whitespace)?;
    if content.trim().is_empty() {
        return None;
    }
    if ["•", "◦", "▪", "‣", "-", "*", "–", "—"].contains(&prefix) {
        return Some((prefix.into(), content.trim().into(), "bullet"));
    }
    let digits = prefix.trim_start_matches('(').trim_end_matches(['.', ')']);
    if !digits.is_empty()
        && digits.len() <= 4
        && digits.chars().all(|character| character.is_ascii_digit())
        && (prefix.ends_with('.') || prefix.ends_with(')'))
    {
        return Some((prefix.into(), content.trim().into(), "numbered"));
    }
    None
}
