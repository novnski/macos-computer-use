use crate::{MarkOptions, Observation, VisualMark};
use std::collections::BTreeMap;
#[link(name = "CoreGraphics", kind = "framework")]
unsafe extern "C" {
    fn CGPathGetPathBoundingBox(path: *const c_void) -> CGRect;
}
pub(crate) fn marks(
    capture: &ScreenCapture,
    observation: &Observation,
    options: &MarkOptions,
    control: &RequestControl,
) -> Result<MarksResult, EngineError> {
    let started = Instant::now();
    let mut found = Vec::new();
    let mut errors = BTreeMap::new();
    let mut text_level = "none".to_string();
    if options.sources.iter().any(|value| value == "ax") {
        for element in &observation.elements {
            let Some(frame) = element.frame else {
                continue;
            };
            let role = element.role.as_deref().unwrap_or_default();
            if element.secure
                || ["AXApplication", "AXWindow", "AXSheet"].contains(&role)
                || !inside(frame, capture.frame)
                || capture
                    .redacted_regions
                    .iter()
                    .any(|mask| crate::perception_state::intersects(frame, *mask))
            {
                continue;
            }
            let interactive = element.actions.iter().any(|action| {
                [
                    "AXPress",
                    "AXPick",
                    "AXConfirm",
                    "AXIncrement",
                    "AXDecrement",
                ]
                .contains(&action.as_str())
            }) || [
                "AXButton",
                "AXCheckBox",
                "AXRadioButton",
                "AXTextField",
                "AXTextArea",
                "AXComboBox",
                "AXSlider",
                "AXLink",
                "AXRow",
                "AXTab",
                "AXPopUpButton",
            ]
            .contains(&role);
            if !interactive && role != "AXStaticText" {
                continue;
            }
            let label = element
                .title
                .as_deref()
                .filter(|value| !value.is_empty())
                .or(element
                    .description
                    .as_deref()
                    .filter(|value| !value.is_empty()))
                .or_else(|| {
                    if ["AXTextField", "AXTextArea", "AXComboBox"].contains(&role) {
                        None
                    } else {
                        element.value.as_deref().or(element.text.as_deref())
                    }
                })
                .unwrap_or_default();
            found.push(VisualMark {
                id: String::new(),
                label: label.chars().take(80).collect(),
                source: "ax".into(),
                bounds: frame,
                element_id: Some(element.id.clone()),
                confidence: 1.0,
            });
        }
    }
    if options.sources.iter().any(|value| value == "text") {
        let level = if options.level == "auto" {
            if ACCURATE_READY.load(Ordering::Acquire) {
                "accurate"
            } else {
                "fast"
            }
        } else {
            &options.level
        };
        let text = TextReadOptions {
            level: level.into(),
            timeout_ms: options
                .timeout_ms
                .saturating_sub(started.elapsed().as_millis() as u64)
                .max(1),
            max_lines: 2000,
            ..TextReadOptions::default()
        };
        let ocr = recognize(
            capture,
            &text,
            capture.pixel_width,
            capture.pixel_height,
            control,
        )?;
        text_level = ocr.level;
        for line in ocr.lines {
            found.push(VisualMark {
                id: String::new(),
                label: line.text,
                source: "text".into(),
                bounds: line.bounds,
                element_id: None,
                confidence: line.confidence,
            });
        }
    }
    if options.sources.iter().any(|value| value == "shapes") {
        let capture = capture.clone();
        let minimum = options.min_size;
        let remaining = options
            .timeout_ms
            .saturating_sub(started.elapsed().as_millis() as u64);
        if remaining == 0 {
            return Err(error(
                "marks_timeout",
                "Native marking exhausted its deadline",
            ));
        }
        let worker_control = control.clone();
        let (shapes, failures) = vision_job(control, remaining, false, move |slot| {
            detect_shapes(&capture, minimum, &slot, &worker_control)
        })?;
        found.extend(shapes);
        errors.extend(failures);
    }
    control.check_before_dispatch()?;
    // AX controls win over text/shape detections of the same pixels. Small controls precede
    // containing panels; proximity alone never merges unrelated neighboring controls.
    found.sort_by(|a, b| {
        source_rank(&a.source)
            .cmp(&source_rank(&b.source))
            .then_with(|| {
                (a.bounds.width * a.bounds.height).total_cmp(&(b.bounds.width * b.bounds.height))
            })
    });
    let mut selected: Vec<VisualMark> = Vec::new();
    for mark in found {
        if mark.bounds.width < 4.0
            || mark.bounds.height < 4.0
            || !inside(mark.bounds, capture.frame)
            || capture
                .redacted_regions
                .iter()
                .any(|mask| crate::perception_state::intersects(mark.bounds, *mask))
        {
            continue;
        }
        if selected
            .iter()
            .any(|previous| overlap_ratio(previous.bounds, mark.bounds) > 0.7)
        {
            continue;
        }
        selected.push(mark);
    }
    selected.sort_by(|a, b| {
        a.bounds
            .y
            .total_cmp(&b.bounds.y)
            .then_with(|| a.bounds.x.total_cmp(&b.bounds.x))
    });
    let truncated = selected.len() > options.max_marks;
    selected.truncate(options.max_marks);
    for (index, mark) in selected.iter_mut().enumerate() {
        mark.id = format!("m{}", index + 1);
    }
    Ok(MarksResult {
        marks: selected,
        truncated,
        annotated: options.annotate,
        text_level,
        errors,
    })
}
fn source_rank(source: &str) -> u8 {
    match source {
        "ax" => 0,
        "text" => 1,
        _ => 2,
    }
}
fn inside(rect: ElementFrame, outer: ElementFrame) -> bool {
    rect.x >= outer.x - 1.0
        && rect.y >= outer.y - 1.0
        && rect.x + rect.width <= outer.x + outer.width + 1.0
        && rect.y + rect.height <= outer.y + outer.height + 1.0
}
fn overlap_ratio(a: ElementFrame, b: ElementFrame) -> f64 {
    crate::perception_state::clip(a, b).map_or(0.0, |overlap| {
        overlap.width * overlap.height / (a.width * a.height).min(b.width * b.height)
    })
}
fn detect_shapes(
    capture: &ScreenCapture,
    minimum: f64,
    slot: &CancelSlot,
    control: &RequestControl,
) -> Result<(Vec<VisualMark>, BTreeMap<String, String>), EngineError> {
    let image = image(&capture.png, capture.pixel_width, capture.pixel_height)?;
    let crop = ElementFrame {
        x: 0.0,
        y: 0.0,
        width: f64::from(capture.pixel_width),
        height: f64::from(capture.pixel_height),
    };
    let mut found = Vec::new();
    let mut errors = BTreeMap::new();
    for source in ["rect", "contour", "region"] {
        control.check_before_dispatch()?;
        let input = if source == "region" {
            difference_image(&image, capture.frame, control)?
        } else {
            image.clone()
        };
        let request = object(if source == "rect" {
            c"VNDetectRectanglesRequest"
        } else {
            c"VNDetectContoursRequest"
        })?;
        *slot
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner) =
            Some((&*request as *const AnyObject) as usize);
        unsafe {
            if source == "rect" {
                let _: () = msg_send![&*request,setMaximumObservations:200usize];
                let _: () = msg_send![&*request,setMinimumConfidence:0.25f32];
                let _: () = msg_send![&*request,setMinimumAspectRatio:0.05f32];
                let _: () = msg_send![&*request,setMaximumAspectRatio:1.0f32];
                let _: () = msg_send![&*request,setQuadratureTolerance:20.0f32];
            } else {
                let _: () = msg_send![&*request,setMaximumImageDimension:2048usize];
                let _: () = msg_send![&*request,setContrastAdjustment:if source=="region"{1.0f32}else{2.0f32}];
                let _: () = msg_send![&*request,setDetectsDarkOnLight:Bool::YES];
            }
        }
        control.check_before_dispatch()?;
        let result = vision_perform(&input, &request);
        control.check_before_dispatch()?;
        *slot
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner) = None;
        if result.is_err() {
            errors.insert(
                source.into(),
                "Public Vision shape request failed on this Mac".into(),
            );
            continue;
        }
        let observations: Option<Retained<NSArray<AnyObject>>> =
            unsafe { msg_send![&*request, results] };
        if source == "rect" {
            for observation in observations
                .iter()
                .flat_map(|values| values.iter())
                .take(200)
            {
                let frame = normalized_screen(capture, crop, vision_bounds(&observation));
                if frame.width >= minimum && frame.height >= minimum {
                    found.push(VisualMark {
                        id: String::new(),
                        label: String::new(),
                        source: source.into(),
                        bounds: frame,
                        element_id: None,
                        confidence: 0.5,
                    });
                }
            }
        } else if let Some(observation) = observations.and_then(|values| values.firstObject()) {
            let top: Retained<NSArray<AnyObject>> =
                unsafe { msg_send![&*observation, topLevelContours] };
            let mut queue: std::collections::VecDeque<_> =
                top.iter().map(|value| (value, 0usize)).collect();
            let mut visited = 0;
            while let Some((contour, depth)) = queue.pop_front() {
                control.check_before_dispatch()?;
                visited += 1;
                if visited > 5000 {
                    errors.insert(
                        source.into(),
                        "Contour traversal reached its 5000-node bound".into(),
                    );
                    break;
                }
                let path: *const c_void = unsafe { msg_send![&*contour, normalizedPath] };
                if !path.is_null() {
                    let bounds = unsafe { CGPathGetPathBoundingBox(path) };
                    let normalized = ElementFrame {
                        x: bounds.origin.x,
                        y: 1.0 - bounds.origin.y - bounds.size.height,
                        width: bounds.size.width,
                        height: bounds.size.height,
                    };
                    let frame = normalized_screen(capture, crop, normalized);
                    if frame.width >= minimum && frame.height >= minimum {
                        found.push(VisualMark {
                            id: String::new(),
                            label: String::new(),
                            source: source.into(),
                            bounds: frame,
                            element_id: None,
                            confidence: 0.5,
                        });
                    }
                }
                if depth < 2 {
                    let children: Retained<NSArray<AnyObject>> =
                        unsafe { msg_send![&*contour, childContours] };
                    queue.extend(children.iter().map(|value| (value, depth + 1)));
                }
            }
        }
    }
    Ok((found, errors))
}
fn difference_image(
    image: &CGImage,
    frame: ElementFrame,
    control: &RequestControl,
) -> Result<CGImage, EngineError> {
    let width = frame.width.round().clamp(1.0, 8192.0) as u32;
    let height = frame.height.round().clamp(1.0, 8192.0) as u32;
    if u64::from(width) * u64::from(height) > 32_000_000 {
        return Err(error(
            "marks_failed",
            "Difference map exceeds its pixel bound",
        ));
    }
    let mut context = CGContext::create_bitmap_context(
        None,
        width as usize,
        height as usize,
        8,
        width as usize * 4,
        &CGColorSpace::create_device_rgb(),
        core_graphics::base::kCGImageAlphaPremultipliedLast
            | core_graphics::base::kCGBitmapByteOrder32Big,
    );
    context.set_rgb_fill_color(1.0, 1.0, 1.0, 1.0);
    let area = CGRect::new(
        &CGPoint::new(0.0, 0.0),
        &CGSize::new(f64::from(width), f64::from(height)),
    );
    context.fill_rect(area);
    context.draw_image(area, image);
    let mut rgba = context.data().to_vec();
    let mut bins = vec![0u32; 4096];
    for (index, pixel) in rgba.chunks_exact(4).step_by(3).enumerate() {
        if index % 4096 == 0 {
            control.check_before_dispatch()?;
        }
        bins[((pixel[0] >> 4) as usize) * 256
            + ((pixel[1] >> 4) as usize) * 16
            + (pixel[2] >> 4) as usize] += 1;
    }
    let dominant = bins
        .iter()
        .enumerate()
        .max_by_key(|(_, count)| *count)
        .map_or(0, |(index, _)| index);
    let background = [
        ((dominant >> 8) * 16 + 8) as i32,
        (((dominant >> 4) & 15) * 16 + 8) as i32,
        ((dominant & 15) * 16 + 8) as i32,
    ];
    for (index, pixel) in rgba.chunks_exact_mut(4).enumerate() {
        if index % 4096 == 0 {
            control.check_before_dispatch()?;
        }
        let difference = pixel[..3]
            .iter()
            .enumerate()
            .map(|(index, value)| (i32::from(*value) - background[index]).abs())
            .max()
            .unwrap_or(0);
        let value = (255 - difference * 3).clamp(0, 255) as u8;
        pixel.copy_from_slice(&[value, value, value, 255]);
    }
    Ok(raw_image(width, height, rgba))
}
