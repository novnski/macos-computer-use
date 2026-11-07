include!("perception_vision_async.inc.rs");
pub(crate) fn recognize(
    capture: &ScreenCapture,
    options: &TextReadOptions,
    returned_width: u32,
    returned_height: u32,
    control: &RequestControl,
) -> Result<OcrResult, EngineError> {
    let started = Instant::now();
    let first_use = if options.level == "accurate" {
        !ACCURATE_READY.load(Ordering::Acquire)
    } else {
        !FAST_READY.load(Ordering::Acquire)
    };
    let cold = options.level == "accurate" && first_use;
    let crop = crate::perception_state::pixel_crop(
        capture.frame,
        capture.pixel_width,
        capture.pixel_height,
        options.region,
        options.image_region,
        returned_width,
        returned_height,
    )?;
    let capture = capture.clone();
    let options = options.clone();
    let worker_control = control.clone();
    let result = vision_job(
        control,
        options.timeout_ms,
        cold,
        crate::native::target_key(&capture.app),
        move |slot| {
            let image = crop_image(
                &image(&capture.png, capture.pixel_width, capture.pixel_height)?,
                crop,
            )?;
            let result = recognize_image(
                &capture,
                &image,
                crop,
                &options,
                &slot,
                &options.level,
                &worker_control,
            );
            let mut result = match result {
                Ok(value) => value,
                Err(ref failure)
                    if options.level == "accurate" && failure.code() == "ocr_failed" =>
                {
                    worker_control.check_before_dispatch()?;
                    ACCURATE_FAILED.store(true, Ordering::Release);
                    let mut value = recognize_image(
                        &capture,
                        &image,
                        crop,
                        &options,
                        &slot,
                        "fast",
                        &worker_control,
                    )?;
                    value.fallback = Some(
                        "Accurate recognition failed on this Mac; fast recognition was used".into(),
                    );
                    value
                }
                Err(error) => return Err(error),
            };
            result.level_fallback = result.fallback.clone();
            result.model_state = if first_use { "first-use" } else { "loaded" }.into();
            result.capture.image_width = returned_width;
            result.capture.image_height = returned_height;
            result.capture.returned_pixel_width = returned_width;
            result.capture.returned_pixel_height = returned_height;
            if options.region.is_some() || options.image_region.is_some() {
                result.image_region = Some(ElementFrame {
                    x: crop.x * f64::from(returned_width) / f64::from(capture.pixel_width),
                    y: crop.y * f64::from(returned_height) / f64::from(capture.pixel_height),
                    width: crop.width * f64::from(returned_width) / f64::from(capture.pixel_width),
                    height: crop.height * f64::from(returned_height)
                        / f64::from(capture.pixel_height),
                });
            }
            result.capture.pixels_per_point = f64::from(returned_width) / capture.frame.width;
            result.capture.pixels_per_point_y = f64::from(returned_height) / capture.frame.height;
            result.elapsed_ms = started.elapsed().as_secs_f64() * 1000.0;
            result.timings.insert("totalMs".into(), result.elapsed_ms);
            Ok(result)
        },
    )?;
    Ok(result)
}
fn recognize_image(
    capture: &ScreenCapture,
    image: &CGImage,
    crop: ElementFrame,
    options: &TextReadOptions,
    slot: &CancelSlot,
    level: &str,
    control: &RequestControl,
) -> Result<OcrResult, EngineError> {
    control.check_before_dispatch()?;
    let request = object(c"VNRecognizeTextRequest")?;
    // Keep cancel and request deallocation mutually exclusive, including the error path.
    struct RequestSlot<'a>(&'a CancelSlot);
    impl Drop for RequestSlot<'_> {
        fn drop(&mut self) {
            *self
                .0
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner) = None;
        }
    }
    *slot
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner) =
        Some((&*request as *const AnyObject) as usize);
    let _slot_guard = RequestSlot(slot);
    let (supported_languages, languages_used) = unsafe {
        let _: () = msg_send![&*request,setRevision:3usize];
        let _: () = msg_send![&*request,setRecognitionLevel:if level=="fast"{1isize}else{0isize}];
        let _: () =
            msg_send![&*request,setUsesLanguageCorrection:Bool::new(options.language_correction)];
        let _: () = msg_send![&*request,setAutomaticallyDetectsLanguage:Bool::new(level=="accurate"&&options.languages.is_empty())];
        if let Some(minimum) = options.min_text_height {
            let height =
                (minimum * f64::from(capture.pixel_height) / capture.frame.height / crop.height)
                    .min(1.0) as f32;
            let _: () = msg_send![&*request,setMinimumTextHeight:height];
        }
        let mut native_error: *mut AnyObject = std::ptr::null_mut();
        let supported: Option<Retained<NSArray<NSString>>> =
            msg_send![&*request,supportedRecognitionLanguagesAndReturnError:&mut native_error];
        let supported = supported.ok_or_else(|| {
            error(
                "unsupported_language",
                "Could not determine supported native recognition languages",
            )
        })?;
        let supported = supported
            .iter()
            .map(|value| value.to_string())
            .collect::<Vec<_>>();
        let mut languages = Vec::new();
        for wanted in &options.languages {
            let matched=supported.iter().find(|value|value.eq_ignore_ascii_case(wanted)).or_else(||supported.iter().find(|value|value.to_lowercase().starts_with(&(wanted.to_lowercase()+"-"))))
                .ok_or_else(||error("unsupported_language",&format!("Native {level} recognition does not support {wanted} on this Mac. Supported: {}.",supported.join(", "))))?;
            languages.push(NSString::from_str(matched));
        }
        if !languages.is_empty() {
            let list = NSArray::from_retained_slice(&languages);
            let _: () = msg_send![&*request,setRecognitionLanguages:&*list];
        }
        (
            supported,
            languages
                .iter()
                .map(|value| value.to_string())
                .collect::<Vec<_>>(),
        )
    };
    control.check_before_dispatch()?;
    vision_perform(image, &request)?;
    control.check_before_dispatch()?;
    if level == "accurate" {
        ACCURATE_READY.store(true, Ordering::Release);
    } else {
        FAST_READY.store(true, Ordering::Release);
    }
    let observations: Option<Retained<NSArray<AnyObject>>> =
        unsafe { msg_send![&*request, results] };
    let mut lines = Vec::new();
    let mut below_min_confidence = 0;
    let mut line_text_truncated = false;
    let mut words_total = 0usize;
    for observation in observations
        .iter()
        .flat_map(|values| values.iter())
        .take(6000)
    {
        control.check_before_dispatch()?;
        let candidates: Retained<NSArray<AnyObject>> =
            unsafe { msg_send![&*observation,topCandidates:1usize] };
        let Some(candidate) = candidates.firstObject() else {
            continue;
        };
        let text: Retained<NSString> = unsafe { msg_send![&*candidate, string] };
        let text = text.to_string();
        let confidence: f32 = unsafe { msg_send![&*candidate, confidence] };
        if text.trim().is_empty() {
            continue;
        }
        if f64::from(confidence) < options.min_confidence {
            below_min_confidence += 1;
            continue;
        }
        let bounds = normalized_screen(capture, crop, vision_bounds(&observation));
        if capture
            .redacted_regions
            .iter()
            .any(|mask| crate::perception_state::intersects(bounds, *mask))
        {
            continue;
        }
        let mut id = stable_text_id(&text, bounds, capture.frame);
        let base = id.clone();
        let mut suffix = 2;
        while lines.iter().any(|line: &OcrLine| line.id == id) {
            id = format!("{base}-{suffix}");
            suffix += 1;
        }
        let mut words = Vec::new();
        if options.include_words || options.structure {
            let mut utf16_offset = 0;
            let mut start = None;
            for character in text.chars().chain(std::iter::once(' ')) {
                control.check_before_dispatch()?;
                if character.is_whitespace() {
                    if let Some((offset, byte)) = start.take() {
                        if words.len() >= 100 || words_total >= 4000 {
                            break;
                        }
                        let range = NSRange {
                            location: offset,
                            length: utf16_offset - offset,
                        };
                        let mut native_error: *mut AnyObject = std::ptr::null_mut();
                        let box_: Option<Retained<AnyObject>> = unsafe {
                            msg_send![&*candidate,boundingBoxForRange:range,error:&mut native_error]
                        };
                        if let Some(box_) = box_ {
                            let bounds = normalized_screen(capture, crop, vision_bounds(&box_));
                            if !capture
                                .redacted_regions
                                .iter()
                                .any(|mask| crate::perception_state::intersects(bounds, *mask))
                            {
                                words.push(OcrWord {
                                    id: format!("{id}.{}", words.len()),
                                    text: text[byte..text
                                        .char_indices()
                                        .scan(0usize, |state, (at, ch)| {
                                            let before = *state;
                                            *state += ch.len_utf16();
                                            Some((at, before))
                                        })
                                        .find(|(_, count)| *count == utf16_offset)
                                        .map_or(text.len(), |(at, _)| at)]
                                        .into(),
                                    bounds,
                                });
                                words_total += 1;
                            }
                        }
                    }
                } else if start.is_none() {
                    let byte = text
                        .char_indices()
                        .scan(0usize, |state, (at, ch)| {
                            let before = *state;
                            *state += ch.len_utf16();
                            Some((at, before))
                        })
                        .find(|(_, count)| *count == utf16_offset)
                        .map_or(text.len(), |(at, _)| at);
                    start = Some((utf16_offset, byte));
                }
                utf16_offset += character.len_utf16();
            }
        }
        line_text_truncated |= text.chars().count() > 2000;
        lines.push(OcrLine {
            id,
            text: text.chars().take(2000).collect(),
            confidence: f64::from(confidence),
            bounds,
            words,
        });
    }
    lines.sort_by(|a, b| {
        (a.bounds.y + a.bounds.height / 2.0).total_cmp(&(b.bounds.y + b.bounds.height / 2.0))
    });
    let mut rows: Vec<Vec<OcrLine>> = Vec::new();
    for line in lines {
        if rows
            .last()
            .and_then(|row| row.first())
            .is_some_and(|anchor| {
                ((anchor.bounds.y + anchor.bounds.height / 2.0)
                    - (line.bounds.y + line.bounds.height / 2.0))
                    .abs()
                    < anchor.bounds.height.min(line.bounds.height) / 2.0
            })
        {
            rows.last_mut().expect("existing row").push(line);
        } else {
            rows.push(vec![line]);
        }
    }
    let lines = rows
        .into_iter()
        .flat_map(|mut row| {
            row.sort_by(|a, b| a.bounds.x.total_cmp(&b.bounds.x));
            row
        })
        .collect::<Vec<_>>();
    let recognized_lines = lines.len();
    let mut chars = 0;
    let mut truncated = words_total >= 4000 || line_text_truncated;
    let mut retained = Vec::new();
    for line in lines {
        if retained.len() >= options.max_lines
            || chars + line.text.chars().count() > options.max_chars
        {
            truncated = true;
            break;
        }
        chars += line.text.chars().count();
        retained.push(line);
    }
    let mut structure = if options.structure {
        Some(document_layout(image, capture, crop, &retained, control)?)
    } else {
        None
    };
    if truncated
        && let Some(structure) = &mut structure {
            structure["truncated"] = serde_json::json!(true);
        }
    let word_count = options
        .include_words
        .then(|| retained.iter().map(|line| line.words.len()).sum());
    if !options.include_words {
        for line in &mut retained {
            line.words.clear();
        }
    }
    let blank = perception_uniform(image);
    Ok(OcrResult {
        revision: 3,
        languages: languages_used,
        supported_languages,
        coordinate_space: "screen-points".into(),
        line_count: retained.len(),
        recognized_lines,
        below_min_confidence,
        chars,
        word_count,
        masked_secure_fields: capture.redactions,
        redactions: capture.redactions,
        model_state: String::new(),
        timings: std::collections::BTreeMap::new(),
        level_fallback: None,
        region: (options.region.is_some() || options.image_region.is_some()).then(|| {
            crate::perception_state::screen_rect(
                capture.frame,
                capture.pixel_width,
                capture.pixel_height,
                crop,
            )
        }),
        image_region: None,
        capture: crate::perception::OcrCaptureGeometry {
            scale: f64::from(capture.pixel_width) / capture.frame.width,
            scale_y: f64::from(capture.pixel_height) / capture.frame.height,
            captured_at: capture
                .source_time
                .as_ref()
                .map(|(_, at)| at.clone())
                .unwrap_or_default(),
            image_width: capture.pixel_width,
            image_height: capture.pixel_height,
            returned_pixel_width: capture.pixel_width,
            returned_pixel_height: capture.pixel_height,
            window_id: capture.window_id,
            bounds: capture.frame,
            pixel_width: capture.pixel_width,
            pixel_height: capture.pixel_height,
            source_pixel_width: capture.pixel_width,
            source_pixel_height: capture.pixel_height,
            pixels_per_point: f64::from(capture.pixel_width) / capture.frame.width,
            pixels_per_point_y: f64::from(capture.pixel_height) / capture.frame.height,
        },
        engine: "VNRecognizeTextRequest".into(),
        level: level.into(),
        lines: retained,
        truncated,
        blank_capture: blank,
        fallback: None,
        structure,
        elapsed_ms: 0.0,
    })
}

fn perception_uniform(image: &CGImage) -> bool {
    let mut context = CGContext::create_bitmap_context(
        None,
        16,
        16,
        8,
        64,
        &CGColorSpace::create_device_rgb(),
        core_graphics::base::kCGImageAlphaPremultipliedLast
            | core_graphics::base::kCGBitmapByteOrder32Big,
    );
    let area = CGRect::new(&CGPoint::new(0.0, 0.0), &CGSize::new(16.0, 16.0));
    context.set_rgb_fill_color(1.0, 1.0, 1.0, 1.0);
    context.fill_rect(area);
    context.draw_image(area, image);
    let pixels = context.data();
    (0..3).all(|channel| {
        let mut low = 255u8;
        let mut high = 0u8;
        for pixel in pixels.as_chunks::<4>().0.iter() {
            low = low.min(pixel[channel]);
            high = high.max(pixel[channel]);
        }
        high.saturating_sub(low) <= 6
    })
}

fn warm_accurate_model(capture: &ScreenCapture, control: &RequestControl) {
    if control.check_before_dispatch().is_err()
        || ACCURATE_READY.load(Ordering::Acquire)
        || ACCURATE_FAILED.load(Ordering::Acquire)
        || ACCURATE_WARMUP_STARTED.swap(true, Ordering::AcqRel)
    {
        return;
    }
    let capture = capture.clone();
    let owner = control.detached_for_session();
    let worker_control = owner.clone();
    let started = start_vision_job(
        &owner,
        crate::native::target_key(&capture.app),
        move |slot| {
            let outcome = (|| {
                worker_control.check_before_dispatch()?;
                let image = image(&capture.png, capture.pixel_width, capture.pixel_height)?;
                let options = TextReadOptions {
                    max_lines: 1,
                    max_chars: 2000,
                    ..Default::default()
                };
                let crop = ElementFrame {
                    x: 0.0,
                    y: 0.0,
                    width: f64::from(capture.pixel_width),
                    height: f64::from(capture.pixel_height),
                };
                recognize_image(
                    &capture,
                    &image,
                    crop,
                    &options,
                    &slot,
                    "accurate",
                    &worker_control,
                )
                .map(|_| ())
            })();
            if let Err(error) = &outcome {
                if error.code() == "ocr_failed" {
                    ACCURATE_FAILED.store(true, Ordering::Release);
                } else {
                    ACCURATE_WARMUP_STARTED.store(false, Ordering::Release);
                }
            }
            outcome
        },
    );
    if started.is_err() {
        ACCURATE_WARMUP_STARTED.store(false, Ordering::Release);
    }
}
