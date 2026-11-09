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
    for (index, pixel) in rgba.as_chunks::<4>().0.iter().step_by(3).enumerate() {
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
    let mut sum = [0u64; 3];
    let mut samples = 0u64;
    for (index, pixel) in rgba.as_chunks::<4>().0.iter().enumerate() {
        if index % 4096 == 0 {
            control.check_before_dispatch()?;
        }
        let bin = ((pixel[0] >> 4) as usize) * 256
            + ((pixel[1] >> 4) as usize) * 16
            + (pixel[2] >> 4) as usize;
        if bin == dominant {
            for channel in 0..3 {
                sum[channel] += u64::from(pixel[channel]);
            }
            samples += 1;
        }
    }
    let background = sum.map(|value| (value / samples.max(1)) as i32);
    for (index, pixel) in rgba.as_chunks_mut::<4>().0.iter_mut().enumerate() {
        if index % 4096 == 0 {
            control.check_before_dispatch()?;
        }
        let difference = pixel[..3]
            .iter()
            .enumerate()
            .map(|(index, value)| (i32::from(*value) - background[index]).abs())
            .max()
            .unwrap_or(0);
        let value = (255 - difference * 8).clamp(0, 255) as u8;
        pixel.copy_from_slice(&[value, value, value, 255]);
    }
    Ok(raw_image(width, height, rgba))
}
