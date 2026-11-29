//! GIF and WebP: the block and chunk structure walked to the end, by the rules the frozen
//! TypeScript comparator applies. Compressed pixel data is not decoded.

use anyhow::{Result, bail, ensure};

use super::structure::ImageInfo;

fn le16(bytes: &[u8], at: usize) -> u16 {
    u16::from_le_bytes([bytes[at], bytes[at + 1]])
}

fn le24(bytes: &[u8], at: usize) -> u32 {
    u32::from(bytes[at]) | u32::from(bytes[at + 1]) << 8 | u32::from(bytes[at + 2]) << 16
}

fn le32(bytes: &[u8], at: usize) -> u32 {
    u32::from_le_bytes([bytes[at], bytes[at + 1], bytes[at + 2], bytes[at + 3]])
}

/// Bytes of a GIF colour table announced by a packed field, or none.
fn gif_table(packed: u8) -> usize {
    if packed & 0x80 != 0 {
        3usize << ((packed & 7) + 1)
    } else {
        0
    }
}

/// Data sub-blocks from `at` to the zero-length terminator: the offset after them and how many
/// data bytes they hold.
fn gif_blocks(bytes: &[u8], mut at: usize) -> Result<(usize, usize)> {
    let mut total = 0usize;
    loop {
        ensure!(at < bytes.len(), "truncated GIF data");
        let size = usize::from(bytes[at]);
        at += 1;
        if size == 0 {
            return Ok((at, total));
        }
        at += size;
        total += size;
    }
}

/// Colour tables and blocks walked to the trailer; every image has a colour table, a valid LZW
/// code size and image data. Bytes after the trailer are ignored.
pub(super) fn gif(bytes: &[u8]) -> Result<ImageInfo> {
    ensure!(bytes.len() >= 13, "truncated GIF");
    let (width, height) = (le16(bytes, 6), le16(bytes, 8));
    ensure!(width != 0 && height != 0, "GIF has no pixels");
    let global_table = bytes[10] & 0x80 != 0;
    let mut at = 13 + gif_table(bytes[10]);
    let mut images = 0usize;
    loop {
        ensure!(at < bytes.len(), "GIF has no trailer");
        let introducer = bytes[at];
        at += 1;
        match introducer {
            0x3b => break,
            // An extension: one label byte, then data sub-blocks.
            0x21 => at = gif_blocks(bytes, at + 1)?.0,
            0x2c => {
                ensure!(at + 9 <= bytes.len(), "truncated GIF image");
                ensure!(
                    le16(bytes, at + 4) != 0 && le16(bytes, at + 6) != 0,
                    "GIF image has no pixels"
                );
                let packed = bytes[at + 8];
                ensure!(
                    global_table || packed & 0x80 != 0,
                    "GIF image has no color table"
                );
                at += 9 + gif_table(packed);
                ensure!(at < bytes.len(), "truncated GIF image");
                let code_size = bytes[at];
                ensure!(
                    (2..=8).contains(&code_size),
                    "GIF image has an invalid code size"
                );
                let (next, data) = gif_blocks(bytes, at + 1)?;
                ensure!(data != 0, "GIF image has no data");
                at = next;
                images += 1;
            }
            _ => bail!("malformed GIF block"),
        }
    }
    ensure!(images != 0, "GIF has no image");
    Ok(ImageInfo {
        mime: "image/gif",
        width: u32::from(width),
        height: u32::from(height),
    })
}

/// A RIFF chunk: its four-byte identifier and its body.
type Chunk<'a> = (&'a [u8], &'a [u8]);

/// RIFF chunks between `start` and `end`, each padded to an even length.
fn chunks(bytes: &[u8], start: usize, end: usize) -> Result<Vec<Chunk<'_>>> {
    let mut list = Vec::new();
    let mut at = start;
    while at + 8 <= end {
        let length = le32(bytes, at + 4) as usize;
        ensure!(at + 8 + length <= end, "truncated WebP chunk");
        list.push((&bytes[at..at + 4], &bytes[at + 8..at + 8 + length]));
        at += 8 + length + (length & 1);
    }
    Ok(list)
}

fn is_image(chunk: &Chunk<'_>) -> bool {
    chunk.0 == b"VP8 " || chunk.0 == b"VP8L"
}

/// A lossy or lossless bitstream header and the data it announces.
fn webp_image(chunk: &Chunk<'_>) -> Result<()> {
    let (id, body) = *chunk;
    if id == b"VP8 " {
        ensure!(body.len() >= 10, "malformed WebP lossy image");
        let tag = le24(body, 0);
        let partition = (tag >> 5) as usize;
        ensure!(
            tag & 1 == 0
                && (tag >> 1) & 7 <= 3
                && (tag >> 4) & 1 == 1
                && partition != 0
                && 10 + partition <= body.len()
                && body[3..6] == [0x9d, 0x01, 0x2a]
                && le16(body, 6) & 0x3fff != 0
                && le16(body, 8) & 0x3fff != 0,
            "malformed WebP lossy image"
        );
        return Ok(());
    }
    ensure!(
        body.len() > 5 && body[0] == 0x2f && le32(body, 1) >> 29 == 0,
        "malformed WebP lossless image"
    );
    Ok(())
}

/// The simple format's image, or the extended format's image or animation frames, each with a
/// valid bitstream header.
pub(super) fn webp(bytes: &[u8]) -> Result<ImageInfo> {
    ensure!(bytes.len() >= 20, "truncated WebP");
    let riff = u64::from(le32(bytes, 4)) + 8;
    ensure!(riff <= bytes.len() as u64 && riff >= 20, "truncated WebP");
    let list = chunks(bytes, 12, usize::try_from(riff)?)?;
    let Some(first) = list.first() else {
        bail!("WebP has no image")
    };
    let (id, header) = *first;
    if is_image(first) {
        webp_image(first)?;
        let (width, height) = if id == b"VP8 " {
            (
                u32::from(le16(header, 6) & 0x3fff),
                u32::from(le16(header, 8) & 0x3fff),
            )
        } else {
            let bits = le32(header, 1);
            ((bits & 0x3fff) + 1, ((bits >> 14) & 0x3fff) + 1)
        };
        return Ok(ImageInfo {
            mime: "image/webp",
            width,
            height,
        });
    }
    ensure!(id == b"VP8X" && header.len() >= 10, "malformed WebP header");
    if header[0] & 2 != 0 {
        ensure!(
            list.iter()
                .any(|(id, body)| *id == b"ANIM" && body.len() >= 6),
            "animated WebP has no animation header"
        );
        let frames: Vec<&Chunk<'_>> = list.iter().filter(|(id, _)| *id == b"ANMF").collect();
        ensure!(!frames.is_empty(), "animated WebP has no frames");
        for (_, frame) in frames {
            ensure!(frame.len() >= 16, "truncated WebP frame");
            let inner = chunks(frame, 16, frame.len())?;
            let Some(image) = inner.iter().find(|chunk| is_image(chunk)) else {
                bail!("WebP frame has no image")
            };
            webp_image(image)?;
        }
    } else {
        let Some(image) = list.iter().find(|chunk| is_image(chunk)) else {
            bail!("WebP has no image")
        };
        webp_image(image)?;
    }
    Ok(ImageInfo {
        mime: "image/webp",
        width: 1 + le24(header, 4),
        height: 1 + le24(header, 7),
    })
}
