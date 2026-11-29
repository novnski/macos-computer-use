//! Is this file a complete PNG, JPEG, GIF or WebP image, and what size does it declare?
//!
//! The rules are the ones the frozen TypeScript comparator applies: every PNG chunk checksummed
//! and the image data inflated to exactly the size the header implies; every JPEG segment walked
//! through the end marker; GIF and WebP in the sibling module. Nothing here comes from the
//! product's image crates: checksums are computed below and PNG data is inflated by the system
//! zlib.

use std::collections::{BTreeMap, BTreeSet};
use std::ffi::{c_int, c_ulong};

use anyhow::{Result, bail, ensure};

use super::container;

/// What a complete image file declares about itself.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct ImageInfo {
    pub mime: &'static str,
    pub width: u32,
    pub height: u32,
}

/// A 16 MiB file may not expand into an unbounded decode.
const MAX_RAW_BYTES: u64 = 256 * 1024 * 1024;
const PNG_SIGNATURE: [u8; 8] = [137, 80, 78, 71, 13, 10, 26, 10];

#[link(name = "z")]
unsafe extern "C" {
    fn uncompress(
        dest: *mut u8,
        dest_len: *mut c_ulong,
        source: *const u8,
        source_len: c_ulong,
    ) -> c_int;
}

/// The format, by the file's first bytes, in the order the comparator tries them.
pub fn format_of(bytes: &[u8]) -> Option<&'static str> {
    if bytes.starts_with(&PNG_SIGNATURE) {
        Some("png")
    } else if bytes.starts_with(&[0xff, 0xd8]) {
        Some("jpeg")
    } else if bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a") {
        Some("gif")
    } else if bytes.len() >= 12 && bytes.starts_with(b"RIFF") && &bytes[8..12] == b"WEBP" {
        Some("webp")
    } else {
        None
    }
}

/// Checks the whole file. An error says why the file is not a complete image of its format,
/// in the comparator's words.
pub fn inspect(bytes: &[u8]) -> Result<ImageInfo> {
    match format_of(bytes) {
        Some("png") => png(bytes),
        Some("jpeg") => jpeg(bytes),
        Some("gif") => container::gif(bytes),
        Some(_) => container::webp(bytes),
        None => bail!("unrecognised data"),
    }
}

fn be16(bytes: &[u8], at: usize) -> u16 {
    u16::from_be_bytes([bytes[at], bytes[at + 1]])
}

fn be32(bytes: &[u8], at: usize) -> u32 {
    u32::from_be_bytes([bytes[at], bytes[at + 1], bytes[at + 2], bytes[at + 3]])
}

fn crc_table() -> [u32; 256] {
    let mut table = [0u32; 256];
    for (n, slot) in table.iter_mut().enumerate() {
        let mut value = n as u32;
        for _ in 0..8 {
            value = if value & 1 == 1 {
                0xedb8_8320 ^ (value >> 1)
            } else {
                value >> 1
            };
        }
        *slot = value;
    }
    table
}

fn crc32(table: &[u32; 256], bytes: &[u8]) -> u32 {
    let mut crc = !0u32;
    for &byte in bytes {
        crc = table[((crc ^ u32::from(byte)) & 0xff) as usize] ^ (crc >> 8);
    }
    !crc
}

/// The inflated zlib stream, or None when it does not inflate within `limit` bytes.
fn inflate(stream: &[u8], limit: usize) -> Option<Vec<u8>> {
    let mut raw = vec![0u8; limit];
    let mut length = c_ulong::try_from(limit).ok()?;
    let source_length = c_ulong::try_from(stream.len()).ok()?;
    // SAFETY: both pointers are valid for the lengths passed with them, and zlib writes at most
    // `length` bytes to `raw` and stores the number written back into `length`.
    let code = unsafe {
        uncompress(
            raw.as_mut_ptr(),
            &mut length,
            stream.as_ptr(),
            source_length,
        )
    };
    if code != 0 {
        return None;
    }
    raw.truncate(usize::try_from(length).ok()?);
    Some(raw)
}

struct PngHeader {
    width: u32,
    height: u32,
    depth: u8,
    colour: u8,
    interlaced: bool,
}

fn png_header(body: &[u8]) -> Result<PngHeader> {
    let header = PngHeader {
        width: be32(body, 0),
        height: be32(body, 4),
        depth: body[8],
        colour: body[9],
        interlaced: body[12] == 1,
    };
    let depth_allowed = matches!(
        (header.colour, header.depth),
        (0, 1 | 2 | 4 | 8 | 16) | (2 | 4 | 6, 8 | 16) | (3, 1 | 2 | 4 | 8)
    );
    ensure!(
        header.width != 0
            && header.height != 0
            && header.width <= 0x7fff_ffff
            && header.height <= 0x7fff_ffff
            && depth_allowed
            && body[10] == 0
            && body[11] == 0
            && body[12] <= 1,
        "unsupported PNG header"
    );
    Ok(header)
}

/// Rows and bytes per row (filter byte included) of each pass that holds pixels.
fn png_passes(header: &PngHeader) -> Vec<(u64, u64)> {
    let channels: u64 = match header.colour {
        0 | 3 => 1,
        2 => 3,
        4 => 2,
        _ => 4,
    };
    let row_bytes = |width: u64| (width * channels * u64::from(header.depth)).div_ceil(8);
    let adam7: &[(u64, u64, u64, u64)] = &[
        (0, 0, 8, 8),
        (4, 0, 8, 8),
        (0, 4, 4, 8),
        (2, 0, 4, 4),
        (0, 2, 2, 4),
        (1, 0, 2, 2),
        (0, 1, 1, 2),
    ];
    let whole: &[(u64, u64, u64, u64)] = &[(0, 0, 1, 1)];
    let (width, height) = (u64::from(header.width), u64::from(header.height));
    (if header.interlaced { adam7 } else { whole })
        .iter()
        .map(|&(x, y, dx, dy)| {
            (
                height.saturating_sub(y).div_ceil(dy),
                1 + row_bytes(width.saturating_sub(x).div_ceil(dx)),
            )
        })
        .filter(|&(rows, row)| rows > 0 && row > 1)
        .collect()
}

fn png(bytes: &[u8]) -> Result<ImageInfo> {
    let table = crc_table();
    let mut at = 8usize;
    let mut header: Option<PngHeader> = None;
    let (mut palette, mut ended, mut data_chunks) = (false, false, 0usize);
    let mut data = Vec::new();
    while at < bytes.len() {
        ensure!(bytes.len() - at >= 12, "truncated PNG chunk");
        let length = be32(bytes, at) as usize;
        ensure!(bytes.len() - at - 12 >= length, "truncated PNG chunk");
        let kind = &bytes[at + 4..at + 8];
        let body = &bytes[at + 8..at + 8 + length];
        ensure!(
            crc32(&table, &bytes[at + 4..at + 8 + length]) == be32(bytes, at + 8 + length),
            "PNG checksum mismatch"
        );
        at += 12 + length;
        if header.is_none() {
            ensure!(kind == b"IHDR" && length == 13, "missing PNG header");
            header = Some(png_header(body)?);
        } else if kind == b"PLTE" {
            palette = true;
        } else if kind == b"IDAT" {
            data_chunks += 1;
            data.extend_from_slice(body);
        } else if kind == b"IEND" {
            ended = true;
            break;
        }
    }
    let Some(header) = header else {
        bail!("PNG has no end chunk")
    };
    ensure!(ended && at == bytes.len(), "PNG has no end chunk");
    ensure!(data_chunks > 0, "PNG has no image data");
    ensure!(
        header.colour != 3 || palette,
        "palette PNG without a palette"
    );
    let passes = png_passes(&header);
    let expected = passes.iter().try_fold(0u64, |sum, &(rows, row)| {
        sum.checked_add(rows.checked_mul(row)?)
    });
    let Some(expected) = expected.filter(|&size| size <= MAX_RAW_BYTES) else {
        bail!("PNG is too large to verify")
    };
    let expected = usize::try_from(expected)?;
    let Some(raw) = inflate(&data, expected + 1) else {
        bail!("PNG image data does not decompress")
    };
    ensure!(raw.len() == expected, "PNG image data has the wrong size");
    let mut position = 0usize;
    for &(rows, row) in &passes {
        for _ in 0..rows {
            ensure!(raw[position] <= 4, "PNG row filter is invalid");
            position += usize::try_from(row)?;
        }
    }
    Ok(ImageInfo {
        mime: "image/png",
        width: header.width,
        height: header.height,
    })
}

fn jpeg_quantization(body: &[u8], tables: &mut BTreeSet<u8>) -> Result<()> {
    ensure!(!body.is_empty(), "empty JPEG quantization table");
    let mut at = 0usize;
    while at < body.len() {
        let (precision, table) = (body[at] >> 4, body[at] & 15);
        ensure!(
            precision <= 1 && table <= 3,
            "malformed JPEG quantization table"
        );
        tables.insert(table);
        at += 1 + 64 * (usize::from(precision) + 1);
        ensure!(at <= body.len(), "truncated JPEG quantization table");
    }
    Ok(())
}

fn jpeg_huffman(body: &[u8]) -> Result<()> {
    ensure!(!body.is_empty(), "empty JPEG Huffman table");
    let mut at = 0usize;
    while at < body.len() {
        ensure!(
            body[at] >> 4 <= 1 && body[at] & 15 <= 3 && at + 17 <= body.len(),
            "malformed JPEG Huffman table"
        );
        let symbols: usize = body[at + 1..at + 17].iter().map(|&n| usize::from(n)).sum();
        at += 17 + symbols;
        ensure!(
            symbols <= 256 && at <= body.len(),
            "truncated JPEG Huffman table"
        );
    }
    Ok(())
}

struct JpegFrame {
    width: u32,
    height: u32,
    lossless: bool,
    /// Component identifier to the quantization table it names.
    components: BTreeMap<u8, u8>,
}

fn jpeg_frame(marker: u8, body: &[u8]) -> Result<JpegFrame> {
    let lossless = marker & 3 == 3;
    ensure!(body.len() >= 6, "malformed JPEG frame header");
    let count = usize::from(body[5]);
    let precision_allowed = if lossless {
        (2..=16).contains(&body[0])
    } else {
        matches!(body[0], 8 | 12)
    };
    ensure!(
        count != 0 && body.len() == 6 + 3 * count && precision_allowed,
        "malformed JPEG frame header"
    );
    let mut components = BTreeMap::new();
    for component in body[6..].as_chunks::<3>().0 {
        let (h, v) = (component[1] >> 4, component[1] & 15);
        ensure!(
            (1..=4).contains(&h) && (1..=4).contains(&v) && component[2] <= 3,
            "malformed JPEG frame component"
        );
        components.insert(component[0], component[2]);
    }
    let frame = JpegFrame {
        height: u32::from(be16(body, 1)),
        width: u32::from(be16(body, 3)),
        lossless,
        components,
    };
    ensure!(
        frame.width != 0 && frame.height != 0,
        "JPEG frame has no pixels"
    );
    Ok(frame)
}

fn jpeg_scan_header(frame: &JpegFrame, tables: &BTreeSet<u8>, body: &[u8]) -> Result<()> {
    let count = usize::from(body.first().copied().unwrap_or(0));
    ensure!(
        count != 0 && count <= 4 && body.len() == 4 + 2 * count,
        "malformed JPEG scan header"
    );
    for index in 0..count {
        let Some(table) = frame.components.get(&body[1 + 2 * index]) else {
            bail!("JPEG scan names an unknown component")
        };
        ensure!(
            frame.lossless || tables.contains(table),
            "JPEG quantization table is missing"
        );
    }
    Ok(())
}

/// Bytes after the end marker, such as appended images, are ignored, as the comparator does.
fn jpeg(bytes: &[u8]) -> Result<ImageInfo> {
    let mut at = 2usize;
    let mut frame: Option<JpegFrame> = None;
    let mut tables = BTreeSet::new();
    let mut scans = 0usize;
    loop {
        ensure!(bytes.get(at) == Some(&0xff), "malformed JPEG marker");
        while bytes.get(at) == Some(&0xff) {
            at += 1;
        }
        let Some(&marker) = bytes.get(at) else {
            bail!("JPEG has no end marker")
        };
        at += 1;
        if marker == 0xd9 {
            break;
        }
        if marker == 0x01 || (0xd0..=0xd7).contains(&marker) {
            continue;
        }
        ensure!(marker != 0x00 && marker != 0xd8, "malformed JPEG marker");
        ensure!(at + 2 <= bytes.len(), "truncated JPEG segment");
        let length = usize::from(be16(bytes, at));
        ensure!(
            length >= 2 && at + length <= bytes.len(),
            "truncated JPEG segment"
        );
        let body = &bytes[at + 2..at + length];
        at += length;
        match marker {
            0xdb => jpeg_quantization(body, &mut tables)?,
            0xc4 => jpeg_huffman(body)?,
            0xc0..=0xcf if !matches!(marker, 0xc8 | 0xcc) => {
                ensure!(frame.is_none(), "JPEG has more than one frame");
                frame = Some(jpeg_frame(marker, body)?);
            }
            0xda => {
                let Some(frame) = &frame else {
                    bail!("JPEG scan before its frame header")
                };
                jpeg_scan_header(frame, &tables, body)?;
                // Entropy-coded data runs to the next marker; FF00 is a stuffed byte and
                // FFD0 to FFD7 are restarts.
                let start = at;
                while at + 1 < bytes.len()
                    && !(bytes[at] == 0xff
                        && bytes[at + 1] != 0
                        && !(0xd0..=0xd7).contains(&bytes[at + 1]))
                {
                    at += 1;
                }
                ensure!(at + 1 < bytes.len(), "JPEG scan is truncated");
                ensure!(at != start, "JPEG scan has no data");
                scans += 1;
            }
            _ => {}
        }
    }
    let Some(frame) = frame.filter(|_| scans > 0) else {
        bail!("JPEG has no image data")
    };
    Ok(ImageInfo {
        mime: "image/jpeg",
        width: frame.width,
        height: frame.height,
    })
}
