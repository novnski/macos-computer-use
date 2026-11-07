    fn compose_display_window(output: &mut [u8], display: &super::CaptureDisplay,
        row: &DisplayWindowRow, image: &RawCapture, control: &RequestControl) -> Result<(), EngineError> {
        let width = display.pixel_width as usize;
        let height = display.pixel_height as usize;
        let sx = width as f64 / display.frame.width;
        let sy = height as f64 / display.frame.height;
        let x0 = ((row.frame.x - display.frame.x) * sx).floor().clamp(0.0, width as f64) as usize;
        let y0 = ((row.frame.y - display.frame.y) * sy).floor().clamp(0.0, height as f64) as usize;
        let x1 = ((row.frame.x + row.frame.width - display.frame.x) * sx).ceil().clamp(0.0, width as f64) as usize;
        let y1 = ((row.frame.y + row.frame.height - display.frame.y) * sy).ceil().clamp(0.0, height as f64) as usize;
        for y in y0..y1 {
            capture_checkpoint(control)?;
            let global_y = display.frame.y + (y as f64 + 0.5) / sy;
            let source_y = (((global_y - row.frame.y) / row.frame.height) * f64::from(image.height))
                .floor().clamp(0.0, f64::from(image.height - 1)) as usize;
            for x in x0..x1 {
                let global_x = display.frame.x + (x as f64 + 0.5) / sx;
                let source_x = (((global_x - row.frame.x) / row.frame.width) * f64::from(image.width))
                    .floor().clamp(0.0, f64::from(image.width - 1)) as usize;
                let source = (source_y * image.width as usize + source_x) * 4;
                let target = (y * width + x) * 4;
                let alpha = u32::from(image.rgba[source + 3]);
                for channel in 0..3 {
                    output[target + channel] = ((u32::from(image.rgba[source + channel]) * alpha
                        + u32::from(output[target + channel]) * (255 - alpha) + 127) / 255) as u8;
                }
            }
        }
        Ok(())
    }

    fn display_translate_regions(regions: &[ElementFrame], ax_frame: ElementFrame, quartz_frame: ElementFrame) -> Vec<ElementFrame> {
        regions.iter().map(|region| ElementFrame {
            x: region.x - ax_frame.x + quartz_frame.x,
            y: region.y - ax_frame.y + quartz_frame.y,
            width: region.width, height: region.height,
        }).collect()
    }

    fn display_validate_privacy(frame: ElementFrame, regions: &[ElementFrame]) -> Result<(), EngineError> {
        if std::iter::once(&frame).chain(regions.iter()).any(|frame| {
            ![frame.x, frame.y, frame.width, frame.height, frame.x + frame.width, frame.y + frame.height]
                .iter().all(|value| value.is_finite()) || frame.width <= 0.0 || frame.height <= 0.0
        }) { return Err(display_capture_error("invalid privacy geometry")); }
        Ok(())
    }

    fn display_redact_rgba(rgba: &mut [u8], width: u32, height: u32, frame: ElementFrame,
        regions: &[ElementFrame], control: &RequestControl) -> Result<(), EngineError> {
        display_validate_privacy(frame, regions)?;
        let sx = f64::from(width) / frame.width;
        let sy = f64::from(height) / frame.height;
        for region in regions {
            capture_checkpoint(control)?;
            let x0 = ((region.x - frame.x) * sx).floor().clamp(0.0, f64::from(width)) as usize;
            let y0 = ((region.y - frame.y) * sy).floor().clamp(0.0, f64::from(height)) as usize;
            let x1 = ((region.x + region.width - frame.x) * sx).ceil().clamp(0.0, f64::from(width)) as usize;
            let y1 = ((region.y + region.height - frame.y) * sy).ceil().clamp(0.0, f64::from(height)) as usize;
            for y in y0..y1 {
                capture_checkpoint(control)?;
                let start = (y * width as usize + x0) * 4;
                let end = (y * width as usize + x1) * 4;
                for pixel in rgba[start..end].as_chunks_mut::<4>().0.iter_mut() { pixel.copy_from_slice(&[120, 120, 120, 255]); }
            }
        }
        capture_checkpoint(control)
    }
