    pub fn capture(options: &CaptureOptions) -> Result<ScreenCapture, EngineError> {
        let current_permissions = permissions();
        if !current_permissions.accessibility {
            return Err(EngineError::AccessibilityNotAllowed);
        }
        if !current_permissions.screen_recording {
            return Err(EngineError::ScreenRecordingNotAllowed);
        }
        let started = Instant::now();
        let app = resolve_target(&options.target)?;
        let root = AXUIElement::application(app.pid);
        root.set_messaging_timeout(2.5)
            .map_err(|error| EngineError::AccessibilityRead(error.to_string()))?;
        let window = root
            .focused_window()
            .or_else(|_| root.main_window())
            .map_err(|error| EngineError::AccessibilityRead(error.to_string()))?;
        let frame = frame(&window).ok_or_else(|| {
            EngineError::AccessibilityRead("focused window has no finite frame".to_string())
        })?;
        let (window_id, bounds) = core_graphics_window(app.pid, frame)?;
        let image = create_image(
            bounds,
            kCGWindowListOptionIncludingWindow,
            window_id,
            kCGWindowImageBoundsIgnoreFraming | kCGWindowImageBestResolution,
        )
        .ok_or_else(|| EngineError::Capture("CoreGraphics returned no image".to_string()))?;
        let pixel_width = u32::try_from(image.width())
            .map_err(|_| EngineError::Capture("image width exceeds u32".to_string()))?;
        let pixel_height = u32::try_from(image.height())
            .map_err(|_| EngineError::Capture("image height exceeds u32".to_string()))?;
        let png = encode_png(&image)?;
        Ok(ScreenCapture {
            app,
            window_id,
            frame,
            pixel_width,
            pixel_height,
            png,
            elapsed_ms: started.elapsed().as_secs_f64() * 1_000.0,
        })
    }

    fn core_graphics_window(
        pid: i32,
        expected: ElementFrame,
    ) -> Result<(CGWindowID, CGRect), EngineError> {
        core_graphics_window_with_options(
            pid,
            expected,
            kCGWindowListOptionOnScreenOnly | kCGWindowListExcludeDesktopElements,
        )
    }

    fn core_graphics_window_any_space(
        pid: i32,
        expected: ElementFrame,
    ) -> Result<(CGWindowID, CGRect), EngineError> {
        core_graphics_window_with_options(pid, expected, kCGWindowListExcludeDesktopElements)
    }

    fn observed_windows(pid: i32, elements: &[ObservedElement]) -> Vec<ObservedWindow> {
        let mut accessibility_windows = elements
            .iter()
            .filter(|element| element.role.as_deref() == Some("AXWindow"))
            .filter_map(|element| {
                element.frame.map(|frame| {
                    (
                        frame,
                        element.title.as_deref().unwrap_or_default().to_string(),
                    )
                })
            })
            .collect::<Vec<_>>();
        if accessibility_windows.is_empty() {
            return Vec::new();
        }
        let Some(list) = create_window_list(kCGWindowListExcludeDesktopElements, kCGNullWindowID)
        else {
            return Vec::new();
        };
        let Some(descriptions) = create_description_from_array(list) else {
            return Vec::new();
        };
        // SAFETY: these are immortal CoreGraphics key constants. The get-rule wrappers retain
        // them while this bounded, passive window-list read is in progress.
        let owner_key = unsafe { CFString::wrap_under_get_rule(kCGWindowOwnerPID) };
        let layer_key = unsafe { CFString::wrap_under_get_rule(kCGWindowLayer) };
        let number_key = unsafe { CFString::wrap_under_get_rule(kCGWindowNumber) };
        let bounds_key = unsafe { CFString::wrap_under_get_rule(kCGWindowBounds) };
        let title_key = unsafe { CFString::wrap_under_get_rule(kCGWindowName) };
        let on_screen_key = unsafe { CFString::wrap_under_get_rule(kCGWindowIsOnscreen) };
        let mut windows = Vec::new();
        for description in descriptions.iter() {
            if dictionary_number(&description, &owner_key) != Some(i64::from(pid))
                || dictionary_number(&description, &layer_key) != Some(0)
            {
                continue;
            }
            let Some(window_id) = dictionary_number(&description, &number_key)
                .and_then(|value| u32::try_from(value).ok())
            else {
                continue;
            };
            let Some(bounds) = description
                .find(&bounds_key)
                .and_then(|value| value.downcast::<CFDictionary>())
                .and_then(|value| CGRect::from_dict_representation(&value))
            else {
                continue;
            };
            let core_graphics_title = dictionary_string(&description, &title_key)
                .filter(|value| !value.is_empty());
            // AX and CoreGraphics can expose different vertical origins in a headless display.
            // Ownership is already exact by pid; dimensions, title when readable and one-to-one
            // removal bind the CG row to a window the app actually exposes through Accessibility.
            let Some(index) = accessibility_windows
                .iter()
                .position(|(frame, accessibility_title)| {
                    (frame.width - bounds.size.width).abs() < 2.0
                        && (frame.height - bounds.size.height).abs() < 2.0
                        && core_graphics_title.as_ref().is_none_or(|title| {
                            accessibility_title.is_empty() || accessibility_title == title
                        })
                })
            else {
                continue;
            };
            let (_, accessibility_title) = accessibility_windows.remove(index);
            let title = core_graphics_title.unwrap_or(accessibility_title);
            windows.push(ObservedWindow {
                window_id,
                title,
                bounds: WindowBounds {
                    x: bounds.origin.x,
                    y: bounds.origin.y,
                    width: bounds.size.width,
                    height: bounds.size.height,
                },
                on_screen: dictionary_bool(&description, &on_screen_key).unwrap_or(false),
                match_strategy: "frame".to_string(),
            });
        }
        windows
    }

    fn core_graphics_window_with_options(
        pid: i32,
        expected: ElementFrame,
        options: u32,
    ) -> Result<(CGWindowID, CGRect), EngineError> {
        let list = create_window_list(
            options,
            kCGNullWindowID,
        )
        .ok_or(EngineError::WindowNotFound)?;
        let descriptions =
            create_description_from_array(list).ok_or(EngineError::WindowNotFound)?;
        // SAFETY: these are immortal CoreGraphics key constants; the get-rule wrappers retain
        // them for the duration of the local CFString values.
        let owner_key = unsafe { CFString::wrap_under_get_rule(kCGWindowOwnerPID) };
        let layer_key = unsafe { CFString::wrap_under_get_rule(kCGWindowLayer) };
        let number_key = unsafe { CFString::wrap_under_get_rule(kCGWindowNumber) };
        let bounds_key = unsafe { CFString::wrap_under_get_rule(kCGWindowBounds) };
        let mut candidates = Vec::new();
        for description in descriptions.iter() {
            if dictionary_number(&description, &owner_key) != Some(i64::from(pid))
                || dictionary_number(&description, &layer_key) != Some(0)
            {
                continue;
            }
            let Some(window_id) = dictionary_number(&description, &number_key)
                .and_then(|value| u32::try_from(value).ok())
            else {
                continue;
            };
            let Some(bounds) = description
                .find(&bounds_key)
                .and_then(|value| value.downcast::<CFDictionary>())
                .and_then(|value| CGRect::from_dict_representation(&value))
            else {
                continue;
            };
            let score = (bounds.origin.x - expected.x).abs()
                + (bounds.origin.y - expected.y).abs()
                + (bounds.size.width - expected.width).abs()
                + (bounds.size.height - expected.height).abs();
            if score.is_finite() {
                candidates.push((score, window_id, bounds));
            }
        }
        candidates.sort_by(|left, right| left.0.total_cmp(&right.0));
        candidates
            .into_iter()
            .next()
            .map(|(_, id, bounds)| (id, bounds))
            .ok_or(EngineError::WindowNotFound)
    }

    fn dictionary_number(
        dictionary: &CFDictionary<CFString, CFType>,
        key: &CFString,
    ) -> Option<i64> {
        dictionary.find(key)?.downcast::<CFNumber>()?.to_i64()
    }

    fn dictionary_string(
        dictionary: &CFDictionary<CFString, CFType>,
        key: &CFString,
    ) -> Option<String> {
        dictionary
            .find(key)?
            .downcast::<CFString>()
            .map(|value| value.to_string())
    }

    fn dictionary_bool(
        dictionary: &CFDictionary<CFString, CFType>,
        key: &CFString,
    ) -> Option<bool> {
        dictionary
            .find(key)?
            .downcast::<CFBoolean>()
            .map(bool::from)
    }

    fn encode_png(image: &core_graphics::image::CGImage) -> Result<Vec<u8>, EngineError> {
        let width = image.width();
        let height = image.height();
        if width == 0
            || height == 0
            || image.bits_per_component() != 8
            || image.bits_per_pixel() != 32
        {
            return Err(EngineError::Capture(format!(
                "unsupported CoreGraphics image {}x{} {}bpc {}bpp",
                width,
                height,
                image.bits_per_component(),
                image.bits_per_pixel()
            )));
        }
        let row_bytes = image.bytes_per_row();
        let data = image.data();
        let source = data.bytes();
        let required = row_bytes
            .checked_mul(height)
            .ok_or_else(|| EngineError::Capture("image byte count overflow".to_string()))?;
        if source.len() < required || row_bytes < width.saturating_mul(4) {
            return Err(EngineError::Capture(
                "CoreGraphics image buffer is shorter than its geometry".to_string(),
            ));
        }
        let mut rgba = vec![0_u8; width.saturating_mul(height).saturating_mul(4)];
        for y in 0..height {
            for x in 0..width {
                let input = y * row_bytes + x * 4;
                let output = (y * width + x) * 4;
                // CGWindow images are 8-bit little-endian premultiplied-first (BGRA in memory).
                rgba[output] = source[input + 2];
                rgba[output + 1] = source[input + 1];
                rgba[output + 2] = source[input];
                rgba[output + 3] = source[input + 3];
            }
        }
        let width = u32::try_from(width)
            .map_err(|_| EngineError::Capture("PNG width exceeds u32".to_string()))?;
        let height = u32::try_from(height)
            .map_err(|_| EngineError::Capture("PNG height exceeds u32".to_string()))?;
        let mut encoded = Vec::new();
        {
            let mut encoder = png::Encoder::new(&mut encoded, width, height);
            encoder.set_color(png::ColorType::Rgba);
            encoder.set_depth(png::BitDepth::Eight);
            let mut writer = encoder
                .write_header()
                .map_err(|error| EngineError::Capture(error.to_string()))?;
            writer
                .write_image_data(&rgba)
                .map_err(|error| EngineError::Capture(error.to_string()))?;
        }
        Ok(encoded)
    }
