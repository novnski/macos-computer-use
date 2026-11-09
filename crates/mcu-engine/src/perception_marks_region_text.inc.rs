// A full-window OCR pass can miss white text in a small filled control. Retry only
// where a corroborated contour parent would otherwise count its direct holes as controls.
#[derive(Default)]
struct ContourTextRegions(BTreeMap<usize, ContourTextRegion>);

struct ContourTextRegion {
    bounds: ElementFrame,
    holes: Vec<ElementFrame>,
}

impl ContourTextRegions {
    fn track(
        &mut self,
        contour: &AnyObject,
        index: usize,
        parent_index: Option<usize>,
        bounds: ElementFrame,
    ) {
        if let Some(parent_index) = parent_index {
            if let Some(parent) = self.0.get_mut(&parent_index)
                && mark_contains(parent.bounds, bounds, 0.0)
                && mark_area(bounds) < mark_area(parent.bounds) * 0.8
            {
                parent.holes.push(bounds);
            }
            return;
        }
        let children: isize = unsafe { msg_send![contour, childContourCount] };
        if (2..=32).contains(&children) && self.0.len() < 256 {
            self.0.insert(
                index,
                ContourTextRegion {
                    bounds,
                    holes: Vec::new(),
                },
            );
        }
    }
}

struct MarkShapeDetection {
    marks: Vec<VisualMark>,
    errors: BTreeMap<String, String>,
    text_regions: ContourTextRegions,
}

fn probe_contour_text(
    capture: &ScreenCapture,
    crop: ElementFrame,
    options: TextReadOptions,
    deadline: Instant,
    control: &RequestControl,
) -> Result<Option<OcrResult>, EngineError> {
    control.check_before_dispatch()?;
    let capture = capture.clone();
    if Instant::now() >= deadline {
        return Ok(None);
    }
    let worker_control = control.clone();
    let job = start_vision_job(
        control,
        crate::native::target_key(&capture.app),
        move |slot| {
            let image = crop_image(
                &image(&capture.png, capture.pixel_width, capture.pixel_height)?,
                crop,
            )?;
            if Instant::now() >= deadline {
                return Err(error(
                    "ocr_timeout",
                    "Marks region OCR deadline elapsed before recognition",
                ));
            }
            recognize_image(
                &capture,
                &image,
                crop,
                &options,
                &slot,
                &options.level,
                &worker_control,
            )
        },
    );
    let Ok((receiver, slot)) = job else {
        control.check_before_dispatch()?;
        return Ok(None);
    };
    loop {
        if let Err(failure) = control.check_before_dispatch() {
            cancel_vision_slot(&slot);
            return Err(failure);
        }
        let remaining = deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            cancel_vision_slot(&slot);
            return Ok(None);
        }
        match receiver.recv_timeout(remaining.min(std::time::Duration::from_millis(10))) {
            Ok(result) => {
                control.check_before_dispatch()?;
                return Ok(result.ok().filter(|_| Instant::now() < deadline));
            }
            Err(std::sync::mpsc::RecvTimeoutError::Timeout) => {}
            Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => return Ok(None),
        }
    }
}

fn recover_contour_words(
    capture: &ScreenCapture,
    found: &mut Vec<VisualMark>,
    regions: &ContourTextRegions,
    level: &str,
    deadline: Instant,
    control: &RequestControl,
) -> Result<Vec<OcrLine>, EngineError> {
    let mut recovered: Vec<OcrLine> = Vec::new();
    if level == "none" || found.len() > 1024 {
        return Ok(recovered);
    }
    let now = Instant::now();
    let budget =
        (deadline.saturating_duration_since(now) / 4).min(std::time::Duration::from_millis(400));
    let retry_deadline = now + budget;
    let mut attempts = 0;
    for region in regions.0.values() {
        control.check_before_dispatch()?;
        if attempts == 2
            || retry_deadline.saturating_duration_since(Instant::now())
                < std::time::Duration::from_millis(50)
        {
            break;
        }
        if region.holes.len() < 2
            || mark_area(region.bounds) > mark_area(capture.frame) * 0.25
            || capture
                .redacted_regions
                .iter()
                .any(|mask| crate::perception_state::intersects(region.bounds, *mask))
            || found
                .iter()
                .any(|mark| mark.source == "text" && mark_contains(region.bounds, mark.bounds, 2.0))
            || recovered
                .iter()
                .any(|line| mark_contains(region.bounds, line.bounds, 2.0))
            || !found
                .iter()
                .any(|mark| mark.source == "region" && mark_iou(region.bounds, mark.bounds) >= 0.6)
        {
            continue;
        }
        let Ok(crop) = crate::perception_state::pixel_crop(
            capture.frame,
            capture.pixel_width,
            capture.pixel_height,
            Some(region.bounds),
            None,
            capture.pixel_width,
            capture.pixel_height,
        ) else {
            continue;
        };
        if mark_area(crop) > 65_536.0 {
            continue;
        }
        let options = TextReadOptions {
            level: level.into(),
            region: Some(region.bounds),
            max_lines: 8,
            max_chars: 512,
            include_words: true,
            ..TextReadOptions::default()
        };
        attempts += 1;
        let Some(ocr) = probe_contour_text(capture, crop, options, retry_deadline, control)? else {
            continue;
        };
        if ocr.truncated || ocr.level != level || ocr.lines.len() != 1 {
            continue;
        }
        let Some(line) = ocr.lines.into_iter().next() else {
            continue;
        };
        let [word] = line.words.as_slice() else {
            continue;
        };
        if line.confidence < 0.3
            || word.text.chars().filter(|ch| ch.is_alphanumeric()).count() < 2
            || !mark_contains(region.bounds, line.bounds, 2.0)
            || !region.holes.iter().all(|hole| {
                mark_contains_point(word.bounds, mark_center(*hole))
                    && mark_contains(word.bounds, *hole, 3.0)
            })
        {
            continue;
        }
        // Require actual OCR geometry for one word covering every direct hole. Blank
        // controls or individually labelled children keep their independent shapes.
        if Instant::now() >= retry_deadline {
            break;
        }
        found.retain(|mark| {
            !["contour", "region"].contains(&mark.source.as_str())
                || !mark_contains(region.bounds, mark.bounds, 2.0)
                || !region
                    .holes
                    .iter()
                    .any(|hole| mark_iou(*hole, mark.bounds) >= 0.6)
        });
        recovered.push(line);
    }
    Ok(recovered)
}
