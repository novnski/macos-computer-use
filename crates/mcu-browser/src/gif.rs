//! Bounded GIF89a encoder. Frames keep capture time on a centisecond clock.
use crate::{BrowserError, BrowserImage};
use serde_json::{Value, json};
use std::{collections::HashMap, io::Cursor};
pub(crate) struct Frame {
    pub captured: f64,
    pub image: BrowserImage,
    pub pixel_ratio: f64,
}
struct Pixels {
    width: usize,
    height: usize,
    rgb: Vec<u8>,
}
fn decode(image: &BrowserImage, max_width: usize) -> Result<Pixels, BrowserError> {
    let mut decoder = png::Decoder::new(Cursor::new(image.png.as_slice()));
    decoder.set_transformations(png::Transformations::EXPAND | png::Transformations::STRIP_16);
    decoder.set_limits(png::Limits {
        bytes: 64 * 1024 * 1024,
    });
    let mut reader = decoder.read_info().map_err(|_| crate::artifact::error())?;
    let mut raw = vec![
        0;
        reader
            .output_buffer_size()
            .filter(|n| *n <= 64 * 1024 * 1024)
            .ok_or_else(crate::artifact::error)?
    ];
    let info = reader
        .next_frame(&mut raw)
        .map_err(|_| crate::artifact::error())?;
    let channels = match info.color_type {
        png::ColorType::Rgb => 3,
        png::ColorType::Rgba => 4,
        png::ColorType::Grayscale => 1,
        png::ColorType::GrayscaleAlpha => 2,
        _ => return Err(crate::artifact::error()),
    };
    let width = (info.width as usize).min(max_width);
    let height = ((info.height as usize) * width / (info.width as usize)).max(1);
    if width > 1600 || height > 8192 || width * height > 4_194_304 {
        return Err(crate::artifact::error());
    }
    let mut rgb = vec![0; width * height * 3];
    for y in 0..height {
        for x in 0..width {
            let src = ((y * info.height as usize / height) * info.width as usize
                + x * info.width as usize / width)
                * channels;
            let dst = (y * width + x) * 3;
            for c in 0..3 {
                rgb[dst + c] = raw[src + if channels < 3 { 0 } else { c }];
            }
        }
    }
    Ok(Pixels { width, height, rgb })
}
fn pixel(p: &mut Pixels, x: i32, y: i32, color: [u8; 3]) {
    if x >= 0 && y >= 0 && (x as usize) < p.width && (y as usize) < p.height {
        let at = (y as usize * p.width + x as usize) * 3;
        p.rgb[at..at + 3].copy_from_slice(&color);
    }
}
fn overlay(p: &mut Pixels, t: f64, duration: f64, actions: &[Value], scale: f64) {
    let fill = ((t / duration.max(1.0)).clamp(0.0, 1.0) * p.width as f64) as usize;
    for y in p.height.saturating_sub(4)..p.height {
        for x in 0..p.width {
            pixel(
                p,
                x as i32,
                y as i32,
                if x < fill {
                    [255, 72, 136]
                } else {
                    [38, 38, 48]
                },
            );
        }
    }
    for action in actions {
        let when = (action["t"].as_f64().unwrap_or(-1.0) / 10.0).round() * 10.0;
        if t < when || t >= when + 1200.0 {
            continue;
        }
        if let (Some(x), Some(y)) = (action["x"].as_f64(), action["y"].as_f64()) {
            let x = (x * scale).round() as i32;
            let y = (y * scale).round() as i32;
            for dy in -15..=15 {
                for dx in -15..=15 {
                    let r = dx * dx + dy * dy;
                    if (100..=225).contains(&r) {
                        pixel(p, x + dx, y + dy, [255, 48, 128]);
                    }
                }
            }
        }
        let label = action["kind"].as_str().unwrap_or("action");
        for y in 7..20 {
            for x in 7..(label.len().min(32) * 6 + 13) {
                pixel(p, x as i32, y, [36, 36, 48]);
            }
        }
        for (i, b) in label.bytes().take(32).enumerate() {
            let glyph = glyph(b.to_ascii_uppercase());
            for (row, bits) in glyph.iter().enumerate() {
                for col in 0..5 {
                    if bits & (1 << (4 - col)) != 0 {
                        pixel(
                            p,
                            10 + (i * 6 + col) as i32,
                            10 + row as i32,
                            [255, 255, 255],
                        );
                    }
                }
            }
        }
    }
}
fn glyph(b: u8) -> [u8; 7] {
    match b {
        b'A' => [14, 17, 17, 31, 17, 17, 17],
        b'B' => [30, 17, 17, 30, 17, 17, 30],
        b'C' => [14, 17, 16, 16, 16, 17, 14],
        b'D' => [30, 17, 17, 17, 17, 17, 30],
        b'E' => [31, 16, 16, 30, 16, 16, 31],
        b'F' => [31, 16, 16, 30, 16, 16, 16],
        b'G' => [14, 17, 16, 23, 17, 17, 15],
        b'H' => [17, 17, 17, 31, 17, 17, 17],
        b'I' => [14, 4, 4, 4, 4, 4, 14],
        b'J' => [7, 2, 2, 2, 18, 18, 12],
        b'K' => [17, 18, 20, 24, 20, 18, 17],
        b'L' => [16, 16, 16, 16, 16, 16, 31],
        b'M' => [17, 27, 21, 21, 17, 17, 17],
        b'N' => [17, 25, 21, 19, 17, 17, 17],
        b'O' => [14, 17, 17, 17, 17, 17, 14],
        b'P' => [30, 17, 17, 30, 16, 16, 16],
        b'Q' => [14, 17, 17, 17, 21, 18, 13],
        b'R' => [30, 17, 17, 30, 20, 18, 17],
        b'S' => [15, 16, 16, 14, 1, 1, 30],
        b'T' => [31, 4, 4, 4, 4, 4, 4],
        b'U' => [17, 17, 17, 17, 17, 17, 14],
        b'V' => [17, 17, 17, 17, 17, 10, 4],
        b'W' => [17, 17, 17, 21, 21, 21, 10],
        b'X' => [17, 17, 10, 4, 10, 17, 17],
        b'Y' => [17, 17, 10, 4, 4, 4, 4],
        b'Z' => [31, 1, 2, 4, 8, 16, 31],
        _ => [0; 7],
    }
}
fn lzw(indices: &[u8]) -> Vec<u8> {
    struct Bits {
        bytes: Vec<u8>,
        pending: u32,
        count: u8,
    }
    impl Bits {
        fn code(&mut self, code: u16, width: u8) {
            self.pending |= u32::from(code) << self.count;
            self.count += width;
            while self.count >= 8 {
                self.bytes.push(self.pending as u8);
                self.pending >>= 8;
                self.count -= 8;
            }
        }
    }
    let mut bits = Bits {
        bytes: Vec::new(),
        pending: 0,
        count: 0,
    };
    let mut dict = HashMap::<(u16, u8), u16>::new();
    let mut next = 258u16;
    let mut width = 9u8;
    bits.code(256, width);
    let mut prefix = u16::from(indices[0]);
    for &byte in &indices[1..] {
        if let Some(&code) = dict.get(&(prefix, byte)) {
            prefix = code;
            continue;
        }
        bits.code(prefix, width);
        if next < 4096 {
            dict.insert((prefix, byte), next);
            next += 1;
            if next > (1 << width) && width < 12 {
                width += 1;
            }
        } else {
            bits.code(256, width);
            dict.clear();
            next = 258;
            width = 9;
        }
        prefix = u16::from(byte);
    }
    bits.code(prefix, width);
    // The decoder adds its final prefix entry before reading the end code.
    if next == (1 << width) && width < 12 {
        width += 1;
    }
    bits.code(257, width);
    if bits.count > 0 {
        bits.bytes.push(bits.pending as u8);
    }
    bits.bytes
}
pub(crate) fn encode(
    frames: Vec<Frame>,
    metadata: Value,
    cancellation: tokio_util::sync::CancellationToken,
    deadline: std::time::Instant,
) -> Result<Value, BrowserError> {
    let duration = metadata["durationMs"]
        .as_f64()
        .ok_or_else(crate::artifact::error)?;
    let max_width = metadata["maxWidth"].as_u64().unwrap_or(800) as usize;
    let actions = metadata["actions"].as_array().cloned().unwrap_or_default();
    if frames.is_empty() || frames.len() > 3000 {
        return Err(crate::artifact::error());
    }
    let mut timeline = frames
        .iter()
        .enumerate()
        .map(|(index, frame)| (frame.captured, index, None))
        .collect::<Vec<_>>();
    for action in &actions {
        let Some(t) = action["t"].as_f64().filter(|t| t.is_finite() && *t >= 0.0) else {
            continue;
        };
        if frames.iter().any(|f| {
            (f.captured / 10.0).round() * 10.0 >= (t / 10.0).round() * 10.0
                && (f.captured / 10.0).round() * 10.0 < (t / 10.0).round() * 10.0 + 1200.0
        }) {
            continue;
        }
        let source = frames
            .iter()
            .enumerate()
            .rev()
            .find(|(_, f)| f.captured <= t)
            .map(|(i, _)| i)
            .unwrap_or(0);
        timeline.push((t, source, Some(frames[source].captured)));
    }
    timeline.sort_by(|a, b| a.0.total_cmp(&b.0));
    let mut output = Vec::new();
    let mut times = Vec::new();
    let mut dimensions = None;
    let mut starts = Vec::new();
    let mut previous = -20.0f64;
    for (captured, _, _) in &timeline {
        let start = (*captured / 10.0).round() * 10.0;
        let start = start.max(previous + 20.0);
        starts.push(start);
        previous = start;
    }
    let end = ((duration / 10.0).round() * 10.0).max(previous + 20.0);
    let mut frame_files = Vec::new();
    let mut frame_bytes = 0usize;
    for (i, (captured, source, copied_from)) in timeline.into_iter().enumerate() {
        let frame = &frames[source];
        if cancellation.is_cancelled() || std::time::Instant::now() >= deadline {
            return Err(BrowserError::Uncertain(
                "recording encoding canceled before publication".into(),
            ));
        }
        let original_width = frame.image.width;
        let mut p = decode(&frame.image, max_width)?;
        if let Some((w, h)) = dimensions {
            if (w, h) != (p.width, p.height) {
                return Err(BrowserError::Operation {
                    code: "recording_dimensions_changed".into(),
                    uncertain: false,
                });
            }
        } else {
            dimensions = Some((p.width, p.height));
            output.extend_from_slice(b"GIF89a");
            output.extend_from_slice(&(p.width as u16).to_le_bytes());
            output.extend_from_slice(&(p.height as u16).to_le_bytes());
            output.extend_from_slice(&[0xf7, 0, 0]);
            for n in 0..256u16 {
                output.extend_from_slice(&[
                    (((n >> 5) & 7) * 255 / 7) as u8,
                    (((n >> 2) & 7) * 255 / 7) as u8,
                    ((n & 3) * 255 / 3) as u8,
                ]);
            }
            output.extend_from_slice(b"\x21\xff\x0bNETSCAPE2.0\x03\x01\x00\x00\x00");
        }
        let scale = p.width as f64 / f64::from(original_width) * frame.pixel_ratio;
        overlay(&mut p, starts[i], duration, &actions, scale);
        let indices = p
            .rgb
            .as_chunks::<3>()
            .0
            .iter()
            .map(|c| (c[0] & 0xe0) | ((c[1] >> 3) & 0x1c) | (c[2] >> 6))
            .collect::<Vec<_>>();
        let delay = (((starts.get(i + 1).copied().unwrap_or(end) - starts[i]) / 10.0).round()
            as u16)
            .max(2);
        output.extend_from_slice(&[0x21, 0xf9, 4, 4]);
        output.extend_from_slice(&delay.to_le_bytes());
        output.extend_from_slice(&[0, 0, 0x2c, 0, 0, 0, 0]);
        output.extend_from_slice(&(p.width as u16).to_le_bytes());
        output.extend_from_slice(&(p.height as u16).to_le_bytes());
        output.extend_from_slice(&[0, 8]);
        for part in lzw(&indices).chunks(255) {
            output.push(part.len() as u8);
            output.extend_from_slice(part);
        }
        output.push(0);
        if output.len() > 64 * 1024 * 1024 {
            return Err(BrowserError::Operation {
                code: "recording_too_large".into(),
                uncertain: false,
            });
        }
        let mut timing = json!({"capturedMs":captured,"startMs":starts[i],"delayMs":u32::from(delay)*10,"source":"capture"});
        if let Some(copied) = copied_from {
            timing["copiedFromMs"] = json!(copied);
        }
        times.push(timing);
        if metadata["keepFrames"] == true {
            let bytes = encode_png(&p)?;
            frame_bytes += bytes.len();
            if frame_bytes > 64 * 1024 * 1024 {
                return Err(crate::artifact::error());
            }
            frame_files.push((format!("frame-{i:05}.png"), bytes));
        }
    }
    output.push(0x3b);
    let (width, height) = dimensions.expect("frames checked");
    let mut meta = metadata.as_object().cloned().unwrap_or_default();
    meta.insert("frameTimes".into(), json!(times));
    meta.insert("frames".into(), json!(times.len()));
    meta.insert("firstFrameMs".into(), json!(starts[0]));
    meta.insert("gifDurationMs".into(), json!(end - starts[0]));
    meta.insert("format".into(), json!("gif"));
    meta.insert(
        "sources".into(),
        json!({"screencast":0,"capture":times.len()}),
    );
    meta.insert("width".into(), json!(width));
    meta.insert("height".into(), json!(height));
    crate::artifact::save_with_frames(
        "recordings",
        "recording.gif",
        &output,
        &Value::Object(meta),
        frame_files,
        Some(&cancellation),
        Some(deadline),
    )
}
fn encode_png(p: &Pixels) -> Result<Vec<u8>, BrowserError> {
    let mut out = Vec::new();
    {
        let mut encoder = png::Encoder::new(&mut out, p.width as u32, p.height as u32);
        encoder.set_color(png::ColorType::Rgb);
        encoder.set_depth(png::BitDepth::Eight);
        let mut writer = encoder
            .write_header()
            .map_err(|_| crate::artifact::error())?;
        writer
            .write_image_data(&p.rgb)
            .map_err(|_| crate::artifact::error())?;
        writer.finish().map_err(|_| crate::artifact::error())?;
    }
    Ok(out)
}
