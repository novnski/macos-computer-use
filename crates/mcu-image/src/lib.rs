//! Bounded validation and pixel reads for retained screenshots and emitted images.
use std::{fmt, io::Cursor};

pub const IMAGE_BYTES_LIMIT: usize = 16 * 1024 * 1024;
const DECODE_LIMIT: usize = 256 * 1024 * 1024;

#[derive(Clone, Copy, Debug)]
pub struct ImageError {
    pub code: &'static str,
    pub message: &'static str,
}

impl ImageError {
    fn new(code: &'static str, message: &'static str) -> Self {
        Self { code, message }
    }
}

impl fmt::Display for ImageError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.message)
    }
}

impl std::error::Error for ImageError {}

pub fn png_dimensions(bytes: &[u8]) -> Result<(u32, u32), ImageError> {
    let invalid = || ImageError::new("invalid_image", "expected a valid, bounded PNG");
    if bytes.is_empty() || bytes.len() > IMAGE_BYTES_LIMIT {
        return Err(invalid());
    }
    let mut decoder = png::Decoder::new(Cursor::new(bytes));
    decoder.set_limits(png::Limits {
        bytes: DECODE_LIMIT,
    });
    let mut reader = decoder.read_info().map_err(|_| invalid())?;
    let (width, height) = (reader.info().width, reader.info().height);
    if width == 0 || height == 0 {
        return Err(invalid());
    }
    // Retained validator bounds include one filter byte per row, including tiny tall PNGs.
    // Arithmetic precedes row traversal and never allocates based on an unchecked dimension.
    let passes: &[(u64, u64, u64, u64)] = if reader.info().interlaced {
        &[
            (0, 0, 8, 8),
            (4, 0, 8, 8),
            (0, 4, 4, 8),
            (2, 0, 4, 4),
            (0, 2, 2, 4),
            (1, 0, 2, 2),
            (0, 1, 1, 2),
        ]
    } else {
        &[(0, 0, 1, 1)]
    };
    let bits = reader.info().bits_per_pixel() as u64;
    let raw = passes
        .iter()
        .map(|&(x, y, dx, dy)| {
            let columns = u64::from(width).saturating_sub(x).div_ceil(dx);
            let rows = u64::from(height).saturating_sub(y).div_ceil(dy);
            if columns == 0 || rows == 0 {
                0
            } else {
                (1 + (columns * bits).div_ceil(8)) * rows
            }
        })
        .sum::<u64>();
    if raw > DECODE_LIMIT as u64 {
        return Err(ImageError::new(
            "invalid_image",
            "PNG is too large to verify",
        ));
    }
    reader
        .output_buffer_size()
        .filter(|length| *length <= DECODE_LIMIT)
        .ok_or_else(invalid)?;
    // Validate every decoded row/CRC without allocating another full RGBA frame.
    while reader.next_row().map_err(|_| invalid())?.is_some() {}
    reader.finish().map_err(|_| invalid())?;
    Ok((width, height))
}

/// Sniff and fully decode supported retained image formats under fixed allocation limits.
pub fn image_dimensions(bytes: &[u8]) -> Result<(u32, u32, &'static str), ImageError> {
    let invalid = || {
        ImageError::new(
            "invalid_image",
            "expected a complete PNG, GIF, JPEG or WebP image",
        )
    };
    if bytes.is_empty() || bytes.len() > IMAGE_BYTES_LIMIT {
        return Err(invalid());
    }
    let format = image::guess_format(bytes).map_err(|_| invalid())?;
    if format == image::ImageFormat::Png {
        let (width, height) = png_dimensions(bytes)?;
        return Ok((width, height, "image/png"));
    }
    let mime = match format {
        image::ImageFormat::Jpeg if bytes.windows(2).any(|pair| pair == [0xff, 0xd9]) => {
            "image/jpeg"
        }
        image::ImageFormat::Gif if bytes.last() == Some(&0x3b) => "image/gif",
        image::ImageFormat::WebP
            if bytes.len() >= 12
                && u32::from_le_bytes(bytes[4..8].try_into().map_err(|_| invalid())?) as usize
                    + 8
                    == bytes.len() =>
        {
            "image/webp"
        }
        _ => return Err(invalid()),
    };
    let (width, height) = image::ImageReader::with_format(Cursor::new(bytes), format)
        .into_dimensions()
        .map_err(|_| invalid())?;
    if width == 0
        || height == 0
        || width > 8192
        || height > 8192
        || u64::from(width) * u64::from(height) > 16_777_216
    {
        return Err(ImageError::new(
            "invalid_image",
            "image dimensions are too large",
        ));
    }
    let mut reader = image::ImageReader::with_format(Cursor::new(bytes), format);
    let mut limits = image::Limits::default();
    limits.max_image_width = Some(8192);
    limits.max_image_height = Some(8192);
    limits.max_alloc = Some(64 * 1024 * 1024);
    reader.limits(limits);
    reader.decode().map_err(|_| invalid())?;
    Ok((width, height, mime))
}

/// Pixel lookup uses bounded original PNG bytes and never changes their emitted MIME type.
pub fn png_pixel(bytes: &[u8], x: u32, y: u32) -> Result<[u8; 4], ImageError> {
    let (width, height) = png_dimensions(bytes)?;
    if u64::from(width) * u64::from(height) > 16_777_216 {
        return Err(ImageError::new(
            "output_limit",
            "pixel lookup image is too large",
        ));
    }
    if x >= width || y >= height {
        return Err(ImageError::new(
            "invalid_input",
            "pixel lies outside the screenshot",
        ));
    }
    let image = image::load_from_memory_with_format(bytes, image::ImageFormat::Png)
        .map_err(|_| ImageError::new("invalid_image", "PNG could not be decoded"))?
        .to_rgba8();
    Ok(image.get_pixel(x, y).0)
}
