struct FusedMark {
    mark: VisualMark,
    priority: u8,
    absorbs: bool,
}
fn mark_kind(role: &str) -> &'static str {
    match role {
        "AXButton" | "AXMenuButton" => "button",
        "AXPopUpButton" | "AXComboBox" => "popup",
        "AXCheckBox" => "checkbox",
        "AXRadioButton" => "radio",
        "AXTextField" | "AXTextArea" | "AXSearchField" | "AXSecureTextField" => "field",
        "AXLink" => "link",
        "AXSlider" | "AXIncrementor" | "AXScrollBar" => "slider",
        "AXTab" | "AXTabGroup" => "tab",
        "AXRow" | "AXCell" | "AXOutlineRow" => "row",
        "AXMenuItem" | "AXMenuBarItem" => "menu",
        "AXDisclosureTriangle" => "disclosure",
        "AXImage" => "image",
        "AXStaticText" | "AXHeading" => "text",
        _ => "control",
    }
}
fn mark_area(rect: ElementFrame) -> f64 {
    rect.width * rect.height
}
fn mark_center(rect: ElementFrame) -> [f64; 2] {
    [rect.x + rect.width / 2.0, rect.y + rect.height / 2.0]
}
fn mark_contains(outer: ElementFrame, inner: ElementFrame, slack: f64) -> bool {
    outer.x - slack <= inner.x
        && outer.y - slack <= inner.y
        && outer.x + outer.width + slack >= inner.x + inner.width
        && outer.y + outer.height + slack >= inner.y + inner.height
}
fn mark_contains_point(rect: ElementFrame, point: [f64; 2]) -> bool {
    point[0] >= rect.x
        && point[0] <= rect.x + rect.width
        && point[1] >= rect.y
        && point[1] <= rect.y + rect.height
}
fn mark_iou(a: ElementFrame, b: ElementFrame) -> f64 {
    let intersection = crate::perception_state::clip(a, b).map_or(0.0, mark_area);
    intersection / (mark_area(a) + mark_area(b) - intersection).max(1.0)
}
fn mark_overlap(rect: ElementFrame, by: ElementFrame) -> f64 {
    crate::perception_state::clip(rect, by).map_or(0.0, mark_area) / mark_area(rect).max(1.0)
}
fn mark_sources(mark: &mut VisualMark, sources: &[String]) {
    for source in sources {
        if !mark.sources.contains(source) {
            mark.sources.push(source.clone());
        }
    }
    mark.sources.sort();
}
fn mark_symbol(text: &str) -> bool {
    !text.chars().any(char::is_alphanumeric)
        || (text.chars().count() == 1 && "oO0xX".contains(text))
}
fn mark_text_candidate(line: OcrLine, symbols: &mut Vec<ElementFrame>) -> VisualMark {
    let mut bounds = line.bounds;
    let mut label = line.text;
    if line.words.len() > 1 {
        let first = line.words.first().filter(|word| mark_symbol(&word.text));
        let last = line.words.last().filter(|word| mark_symbol(&word.text));
        for word in [first, last].into_iter().flatten() {
            symbols.push(word.bounds);
            let center = mark_center(word.bounds);
            if center[0] < mark_center(bounds)[0] {
                let right = bounds.x + bounds.width;
                bounds.x = word.bounds.x + word.bounds.width;
                bounds.width = (right - bounds.x).max(1.0);
            } else {
                bounds.width = (word.bounds.x - bounds.x).max(1.0);
            }
        }
        if first.is_some() || last.is_some() {
            label = line
                .words
                .iter()
                .enumerate()
                .filter(|(index, _)| {
                    !(*index == 0 && first.is_some())
                        && !(*index + 1 == line.words.len() && last.is_some())
                })
                .map(|(_, word)| word.text.as_str())
                .collect::<Vec<_>>()
                .join(" ");
        }
    }
    VisualMark {
        id: String::new(),
        kind: "text".into(),
        label,
        near: None,
        source: "text".into(),
        sources: vec!["text".into()],
        bounds,
        element_id: None,
        confidence: line.confidence,
    }
}
fn mark_checkpoint(control: &RequestControl, deadline: Instant) -> Result<(), EngineError> {
    control.check_before_dispatch()?;
    if Instant::now() >= deadline {
        return Err(error(
            "marks_timeout",
            "Mark fusion exceeded its bounded deadline",
        ));
    }
    Ok(())
}
type FusedMarks = (Vec<VisualMark>, usize, BTreeMap<String, usize>, bool);
fn fuse_marks(
    found: Vec<VisualMark>,
    symbols: &[ElementFrame],
    window: ElementFrame,
    options: &MarkOptions,
    control: &RequestControl,
    deadline: Instant,
    diagnostics: Option<&MarkDiagnostics>,
) -> Result<FusedMarks, EngineError> {
    let mut ax_text = Vec::new();
    let mut ax = Vec::new();
    let mut text = Vec::new();
    let mut shapes = Vec::new();
    let area = mark_area(window);
    for mut mark in found {
        let Some(bounds) = crate::perception_state::clip(mark.bounds, window) else {
            continue;
        };
        mark.bounds = bounds;
        if mark.source == "ax" {
            if mark.kind == "text" {
                ax_text.push(bounds);
            } else if bounds.width >= 4.0 && bounds.height >= 4.0 && mark_area(bounds) < area * 0.6
            {
                let absorbs = !["control", "image", "row"].contains(&mark.kind.as_str());
                ax.push(FusedMark {
                    mark,
                    priority: 3,
                    absorbs,
                });
            }
        } else if mark.source == "text" {
            let chars = mark
                .label
                .chars()
                .filter(|character| !character.is_whitespace())
                .count();
            if mark.confidence >= 0.3
                && bounds.height >= 4.0
                && chars > 0
                && bounds.width / chars as f64 <= bounds.height * 2.5
            {
                text.push(mark);
            }
        } else {
            shapes.push(mark);
        }
    }
    let mut candidates = Vec::new();
    let mut limited = false;
    for shape in shapes {
        mark_checkpoint(control, deadline)?;
        let rect = shape.bounds;
        if rect.width < options.min_size
            || rect.height < options.min_size
            || mark_area(rect) > area * 0.25
            || (rect.width > window.width * 0.9 && rect.height > window.height * 0.9)
        {
            continue;
        }
        let symbol = symbols.iter().any(|symbol| {
            mark_iou(*symbol, rect) >= 0.25
                || (mark_contains_point(rect, mark_center(*symbol))
                    && mark_area(rect) < mark_area(*symbol) * 4.0)
        });
        if !symbol
            && text.iter().any(|line| {
                let slack = ElementFrame {
                    x: line.bounds.x - 3.0,
                    y: line.bounds.y - (line.bounds.height * 0.3).max(3.0),
                    width: line.bounds.width + 6.0,
                    height: line.bounds.height + 2.0 * (line.bounds.height * 0.3).max(3.0),
                };
                (mark_contains(slack, rect, 0.0) && mark_area(rect) < mark_area(line.bounds) * 0.6)
                    || (shape.source == "rect"
                        && (mark_overlap(rect, line.bounds) > 0.4
                            || (mark_overlap(rect, line.bounds) > 0.35
                                && !mark_contains(rect, line.bounds, -2.0))))
            })
        {
            continue;
        }
        if candidates.len() >= 1024 {
            limited = true;
            break;
        }
        candidates.push(shape);
    }
    if let Some(diagnostics) = diagnostics {
        diagnostics.marks("candidate-shapes", &candidates);
        diagnostics.marks("candidate-text", &text);
    }
    candidates.sort_by(|a, b| {
        (a.source == "rect")
            .cmp(&(b.source == "rect"))
            .then_with(|| mark_area(b.bounds).total_cmp(&mark_area(a.bounds)))
    });
    let mut merged: Vec<VisualMark> = Vec::new();
    for shape in candidates {
        mark_checkpoint(control, deadline)?;
        let rect = shape.bounds;
        let center = mark_center(rect);
        if let Some(previous) = merged.iter_mut().find(|other| {
            mark_iou(other.bounds, rect) >= 0.6
                || (shape.source == "rect"
                    && mark_contains(rect, other.bounds, 2.0)
                    && mark_area(other.bounds) >= mark_area(rect) * 0.2
                    && (mark_center(other.bounds)[0] - center[0]).abs()
                        <= rect.width.max(rect.height) * 0.25
                    && (mark_center(other.bounds)[1] - center[1]).abs()
                        <= rect.width.max(rect.height) * 0.25)
        }) {
            mark_sources(previous, &shape.sources);
            previous.confidence = previous.confidence.max(shape.confidence);
        } else {
            merged.push(shape);
        }
    }
    // Unsupported rectangles may corroborate a contour during merging, but cannot
    // suppress a supported child if they will not survive as marks themselves.
    merged.retain(|shape| {
        shape
            .sources
            .iter()
            .any(|source| ["contour", "region"].contains(&source.as_str()))
    });
    if let Some(diagnostics) = diagnostics {
        diagnostics.marks("merged-shapes", &merged);
    }
    let mut keep = vec![true; merged.len()];
    for (index, outer) in merged.iter().enumerate() {
        mark_checkpoint(control, deadline)?;
        let mut inner = merged
            .iter()
            .enumerate()
            .filter(|(other, shape)| {
                *other != index
                    && mark_contains(outer.bounds, shape.bounds, 0.0)
                    && mark_area(shape.bounds) < mark_area(outer.bounds) * 0.8
            })
            .map(|(index, _)| index)
            .collect::<Vec<_>>();
        // A nested contour chain is one control. Any branching descendants still
        // identify a container, even when enclosed by another intermediate shape.
        inner.sort_by(|left, right| {
            mark_area(merged[*right].bounds).total_cmp(&mark_area(merged[*left].bounds))
        });
        let only = inner.first().copied();
        let multiple_children = inner
            .windows(2)
            .any(|pair| !mark_contains(merged[pair[0]].bounds, merged[pair[1]].bounds, 0.0));
        // Vision can split one visible line into several OCR observations. Use the
        // same row criterion as the final reading order before classifying a panel.
        let mut text_rows: Vec<ElementFrame> = Vec::new();
        for line in text
            .iter()
            .filter(|line| mark_contains(outer.bounds, line.bounds, 2.0))
        {
            if !text_rows.iter().any(|row| {
                (mark_center(*row)[1] - mark_center(line.bounds)[1]).abs()
                    < (row.height.min(line.bounds.height) / 2.0).max(6.0)
            }) {
                text_rows.push(line.bounds);
                if text_rows.len() == 3 {
                    break;
                }
            }
        }
        let text_inside = text_rows.len();
        if multiple_children || text_inside >= 3 {
            keep[index] = false;
            continue;
        }
        if let Some(only) = only {
            let knob = merged[only].bounds;
            if outer.bounds.height < knob.height * 1.6
                && outer.bounds.width > knob.width * 3.0
                && text_inside == 0
            {
                keep[index] = false;
            } else {
                keep[only] = false;
            }
        }
    }
    if let Some(diagnostics) = diagnostics {
        diagnostics.rows("container-filter", merged.len(), merged.iter().enumerate().map(|(index, mark)| serde_json::json!({
            "index": index, "bounds": mark.bounds, "sources": mark.sources, "kept": keep[index],
        })));
    }
    let mut controls = Vec::new();
    for (index, shape) in merged.into_iter().enumerate() {
        if !keep[index] {
            continue;
        }
        let rect = shape.bounds;
        let touch_x =
            rect.x <= window.x + 2.0 || rect.x + rect.width >= window.x + window.width - 2.0;
        let touch_y =
            rect.y <= window.y + 2.0 || rect.y + rect.height >= window.y + window.height - 2.0;
        if touch_x && touch_y && rect.width <= 32.0 && rect.height <= 32.0 {
            continue;
        }
        if let Some(existing) = ax.iter_mut().find(|existing| {
            mark_iou(existing.mark.bounds, rect) >= 0.5
                || (existing.absorbs && mark_contains(existing.mark.bounds, rect, 3.0))
        }) {
            mark_sources(&mut existing.mark, &shape.sources);
        } else {
            controls.push(FusedMark {
                mark: shape,
                priority: 1,
                absorbs: false,
            });
        }
    }
    ax.retain(|item| {
        item.absorbs
            || controls
                .iter()
                .filter(|shape| mark_contains(item.mark.bounds, shape.mark.bounds, 3.0))
                .count()
                < 2
    });
    if let Some(diagnostics) = diagnostics {
        diagnostics.rows(
            "visual-controls",
            controls.len(),
            controls.iter().map(|item| {
                serde_json::json!({
                    "bounds": item.mark.bounds, "sources": item.mark.sources,
                })
            }),
        );
    }
    // A single OCR label cannot belong to multiple independent visual controls.
    // Such lines are commonly neighbouring toolbar glyphs misread as text.
    text.retain(|line| {
        controls
            .iter()
            .filter(|shape| mark_contains_point(line.bounds, mark_center(shape.mark.bounds)))
            .take(2)
            .count()
            < 2
    });
    let mut text_marks = Vec::new();
    for line in &text {
        mark_checkpoint(control, deadline)?;
        let center = mark_center(line.bounds);
        let inside_shape = controls
            .iter()
            .any(|shape| mark_contains(shape.mark.bounds, line.bounds, 4.0));
        if let Some(existing) = ax.iter_mut().find(|item| {
            mark_contains_point(item.mark.bounds, center) && (item.absorbs || !inside_shape)
        }) {
            if existing.mark.label.is_empty() {
                existing.mark.label = line.label.clone();
            }
            mark_sources(&mut existing.mark, &["text".into()]);
            continue;
        }
        if let Some(index) = controls
            .iter()
            .enumerate()
            .filter(|(_, shape)| mark_contains(shape.mark.bounds, line.bounds, 4.0))
            .min_by(|(_, a), (_, b)| mark_area(a.mark.bounds).total_cmp(&mark_area(b.mark.bounds)))
            .map(|(index, _)| index)
        {
            let shape = &mut controls[index];
            if !shape.mark.label.is_empty() {
                shape.mark.label.push(' ');
            }
            shape.mark.label.push_str(&line.label);
            mark_sources(&mut shape.mark, &["text".into()]);
            shape.mark.confidence = shape.mark.confidence.min(line.confidence);
            shape.priority = 2;
            continue;
        }
        if !ax_text
            .iter()
            .any(|rect| mark_contains_point(*rect, center))
        {
            text_marks.push(FusedMark {
                mark: line.clone(),
                priority: 0,
                absorbs: false,
            });
        }
    }
    for shape in &mut controls {
        let rect = shape.mark.bounds;
        if !shape.mark.label.is_empty() {
            shape.mark.kind = if rect.width > rect.height * 4.5 {
                "field"
            } else {
                "button"
            }
            .into();
            continue;
        }
        shape.mark.kind = "icon".into();
        if rect.width <= 28.0 && rect.height <= 28.0 {
            shape.mark.near = text
                .iter()
                .filter(|line| {
                    (mark_center(line.bounds)[1] - mark_center(rect)[1]).abs()
                        <= (rect.height / 2.0).max(6.0)
                        && line.bounds.x >= rect.x + rect.width - 2.0
                        && line.bounds.x <= rect.x + rect.width + rect.height + 12.0
                })
                .min_by(|a, b| a.bounds.x.total_cmp(&b.bounds.x))
                .map(|line| line.label.chars().take(80).collect());
        }
    }
    ax.extend(controls);
    ax.extend(text_marks);
    let total = ax.len();
    let mut counts = BTreeMap::new();
    for mark in &ax {
        for source in &mark.mark.sources {
            *counts.entry(source.clone()).or_insert(0) += 1;
        }
    }
    if ax.len() > options.max_marks {
        ax.sort_by(|a, b| {
            b.priority
                .cmp(&a.priority)
                .then_with(|| mark_area(b.mark.bounds).total_cmp(&mark_area(a.mark.bounds)))
        });
        ax.truncate(options.max_marks);
    }
    ax.sort_by(|a, b| mark_center(a.mark.bounds)[1].total_cmp(&mark_center(b.mark.bounds)[1]));
    let mut rows: Vec<Vec<VisualMark>> = Vec::new();
    for item in ax {
        let mut mark = item.mark;
        mark.label = mark.label.chars().take(80).collect();
        if rows
            .last()
            .and_then(|row| row.first())
            .is_some_and(|anchor| {
                (mark_center(anchor.bounds)[1] - mark_center(mark.bounds)[1]).abs()
                    < (anchor.bounds.height.min(mark.bounds.height) / 2.0).max(6.0)
            })
        {
            rows.last_mut().expect("existing row").push(mark);
        } else {
            rows.push(vec![mark]);
        }
    }
    let mut output = rows
        .into_iter()
        .flat_map(|mut row| {
            row.sort_by(|a, b| a.bounds.x.total_cmp(&b.bounds.x));
            row
        })
        .collect::<Vec<_>>();
    for (index, mark) in output.iter_mut().enumerate() {
        mark.id = format!("m{}", index + 1);
    }
    Ok((output, total, counts, limited))
}
