use std::io::Cursor;
use std::sync::{Arc, Mutex};

use base64::{Engine as _, engine::general_purpose::STANDARD};
use rquickjs::{ArrayBuffer, Ctx, Function, Object, TypedArray, Value};

use crate::isolate::throw_bridge_error;
use crate::{
    IMAGE_BYTES_LIMIT, JsBridge, JsCallContext, JsError, JsImage,
    output::{Output, png_dimensions},
};

fn active_cell(active: &Mutex<Option<JsCallContext>>) -> Result<JsCallContext, JsError> {
    let control = active
        .lock()
        .expect("cell control")
        .clone()
        .ok_or_else(|| JsError::new("background_work_refused", "no active cell"))?;
    control.check()?;
    Ok(control)
}

fn image_bytes(value: Value<'_>, control: &JsCallContext) -> Result<Vec<u8>, JsError> {
    let invalid = || {
        JsError::new(
            "invalid_image",
            "emitImage expects image bytes, an ArrayBuffer, or a data/file URL",
        )
    };
    if let Some(text) = value.as_string() {
        let text = text.to_string().map_err(|_| invalid())?;
        if text.starts_with("file:") {
            let path = url::Url::parse(&text)
                .ok()
                .and_then(|url| url.to_file_path().ok())
                .ok_or_else(invalid)?;
            return crate::utility_fs::read(&path, control);
        }
        let (header, data) = text.split_once(',').ok_or_else(invalid)?;
        if !header.starts_with("data:image/") || !header.ends_with(";base64") {
            return Err(invalid());
        }
        if data.len() > IMAGE_BYTES_LIMIT.div_ceil(3) * 4 {
            return Err(invalid());
        }
        return STANDARD.decode(data).map_err(|_| invalid());
    }
    let pointer = if let Ok(array) = TypedArray::<u8>::from_value(value.clone()) {
        array.as_raw()
    } else if let Some(buffer) = ArrayBuffer::from_value(value.clone()) {
        buffer.as_raw()
    } else {
        None
    }
    .ok_or_else(invalid)?;
    // The original JS value remains rooted. No JavaScript callback runs before the copy,
    // so a typed-array view cannot detach/resize while its exact byte range is borrowed.
    let bytes = unsafe { pointer.as_ref() };
    if bytes.is_empty() || bytes.len() > IMAGE_BYTES_LIMIT {
        return Err(invalid());
    }
    Ok(bytes.to_vec())
}

/// Sniff and fully decode supported retained image formats under fixed allocation limits.
pub fn image_dimensions(bytes: &[u8]) -> Result<(u32, u32, &'static str), JsError> {
    let invalid = || {
        JsError::new(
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
        return Err(JsError::new(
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
pub fn png_pixel(bytes: &[u8], x: u32, y: u32) -> Result<[u8; 4], JsError> {
    let (width, height) = png_dimensions(bytes)?;
    if u64::from(width) * u64::from(height) > 16_777_216 {
        return Err(JsError::new(
            "output_limit",
            "pixel lookup image is too large",
        ));
    }
    if x >= width || y >= height {
        return Err(JsError::new(
            "invalid_input",
            "pixel lies outside the screenshot",
        ));
    }
    let image = image::load_from_memory_with_format(bytes, image::ImageFormat::Png)
        .map_err(|_| JsError::new("invalid_image", "PNG could not be decoded"))?
        .to_rgba8();
    Ok(image.get_pixel(x, y).0)
}

pub(crate) fn install<'js>(
    ctx: &Ctx<'js>,
    bridge: Arc<dyn JsBridge>,
    active: Arc<Mutex<Option<JsCallContext>>>,
    output: Arc<Mutex<Output>>,
) -> rquickjs::Result<()> {
    let upload_active = active.clone();
    let upload_bridge = bridge.clone();
    ctx.globals().set(
        "__mcuStageUpload",
        Function::new(
            ctx.clone(),
            move |ctx: Ctx<'js>, args: String, value: Value<'js>| -> rquickjs::Result<Value<'js>> {
                let control = active_cell(&upload_active)
                    .map_err(|error| throw_bridge_error(&ctx, &error))?;
                if args.len() > 16 * 1024 {
                    return Err(throw_bridge_error(
                        &ctx,
                        &JsError::new("invalid_input", "upload metadata exceeds 16 KiB"),
                    ));
                }
                let args = serde_json::from_str(&args).map_err(|_| {
                    throw_bridge_error(
                        &ctx,
                        &JsError::new("invalid_input", "invalid upload metadata"),
                    )
                })?;
                let array = TypedArray::<u8>::from_value(value).map_err(|_| {
                    throw_bridge_error(
                        &ctx,
                        &JsError::new("invalid_input", "upload requires a byte view"),
                    )
                })?;
                let raw = array.as_raw().ok_or_else(|| {
                    throw_bridge_error(
                        &ctx,
                        &JsError::new("invalid_input", "upload byte view is detached"),
                    )
                })?;
                let source = unsafe { raw.as_ref() };
                if source.len() > 60 * 1024 * 1024 {
                    return Err(throw_bridge_error(
                        &ctx,
                        &JsError::new("output_limit", "upload payload exceeds 60 MiB"),
                    ));
                }
                let value = upload_bridge
                    .stage_upload(args, source.to_vec(), &control)
                    .map_err(|error| throw_bridge_error(&ctx, &error))?;
                control
                    .check()
                    .map_err(|error| throw_bridge_error(&ctx, &error))?;
                let json = serde_json::to_string(&value).map_err(|_| rquickjs::Error::Unknown)?;
                if json.len() > 16 * 1024 {
                    return Err(throw_bridge_error(
                        &ctx,
                        &JsError::new("output_limit", "upload staging metadata exceeds 16 KiB"),
                    ));
                }
                ctx.json_parse(json)
            },
        )?,
    )?;
    let capture_active = active.clone();
    let retained_active = active.clone();
    let retained_bridge = bridge.clone();
    let retained_output = output.clone();
    let accept_active = active.clone();
    let accept_bridge = bridge.clone();
    ctx.globals().set(
        "__mcuCapture",
        Function::new(
            ctx.clone(),
            move |ctx: Ctx<'js>, args: String| -> rquickjs::Result<Object<'js>> {
                let control = active_cell(&capture_active)
                    .map_err(|error| throw_bridge_error(&ctx, &error))?;
                if args.len() > 16 * 1024 {
                    return Err(throw_bridge_error(
                        &ctx,
                        &JsError::new("invalid_input", "capture options exceed 16 KiB"),
                    ));
                }
                let args = serde_json::from_str(&args).map_err(|_| {
                    throw_bridge_error(
                        &ctx,
                        &JsError::new("invalid_input", "invalid capture options"),
                    )
                })?;
                let image = bridge
                    .capture(args, &control)
                    .map_err(|error| throw_bridge_error(&ctx, &error))?;
                control
                    .check()
                    .map_err(|error| throw_bridge_error(&ctx, &error))?;
                if image.bytes.len() > IMAGE_BYTES_LIMIT {
                    return Err(throw_bridge_error(
                        &ctx,
                        &JsError::new("output_limit", "capture exceeds 16 MiB"),
                    ));
                }
                image
                    .validate()
                    .map_err(|error| throw_bridge_error(&ctx, &error))?;
                let object = Object::new(ctx.clone())?;
                object.prop(
                    "bytes",
                    TypedArray::<u8>::new_copy(ctx.clone(), &image.bytes)?,
                )?;
                object.prop("mimeType", image.mime_type)?;
                let metadata =
                    serde_json::to_string(&image.metadata).map_err(|_| rquickjs::Error::Unknown)?;
                object.prop("metadata", ctx.json_parse(metadata)?)?;
                Ok(object)
            },
        )?,
    )?;
    ctx.globals().set(
        "__mcuEmitNativeImage",
        Function::new(
            ctx.clone(),
            move |ctx: Ctx<'js>, handle: String, commit: bool| -> rquickjs::Result<i32> {
                let control = active_cell(&retained_active)
                    .map_err(|error| throw_bridge_error(&ctx, &error))?;
                if handle.is_empty() || handle.len() > 128 {
                    return Err(throw_bridge_error(
                        &ctx,
                        &JsError::new("invalid_input", "invalid native image handle"),
                    ));
                }
                let image = retained_bridge
                    .capture(serde_json::json!({"nativeImageHandle":&handle}), &control)
                    .map_err(|error| throw_bridge_error(&ctx, &error))?;
                let (width, height, mime_type) = image_dimensions(&image.bytes)
                    .map_err(|error| throw_bridge_error(&ctx, &error))?;
                if mime_type != image.mime_type {
                    return Err(throw_bridge_error(
                        &ctx,
                        &JsError::new(
                            "invalid_image",
                            "native image MIME does not match its retained bytes",
                        ),
                    ));
                }
                control
                    .check()
                    .map_err(|error| throw_bridge_error(&ctx, &error))?;
                let index = retained_output
                    .lock()
                    .expect("cell output")
                    .image(JsImage {
                        bytes: image.bytes,
                        provenance: image.provenance,
                        mime_type,
                        metadata: serde_json::json!({"width":width,"height":height}),
                    })
                    .map_err(|error| throw_bridge_error(&ctx, &error))?;
                if commit {
                    retained_bridge
                        .image_delivered(&handle, &control)
                        .map_err(|error| throw_bridge_error(&ctx, &error))?;
                }
                Ok(index as i32)
            },
        )?,
    )?;
    ctx.globals().set(
        "__mcuAcceptNativeImage",
        Function::new(
            ctx.clone(),
            move |ctx: Ctx<'js>, handle: String| -> rquickjs::Result<()> {
                let control = active_cell(&accept_active)
                    .map_err(|error| throw_bridge_error(&ctx, &error))?;
                accept_bridge
                    .image_delivered(&handle, &control)
                    .map_err(|error| throw_bridge_error(&ctx, &error))
            },
        )?,
    )?;
    ctx.globals().set(
        "__mcuEmitImage",
        Function::new(
            ctx.clone(),
            move |ctx: Ctx<'js>, value: Value<'js>, _mime: String| -> rquickjs::Result<()> {
                let control =
                    active_cell(&active).map_err(|error| throw_bridge_error(&ctx, &error))?;
                let bytes = image_bytes(value, &control)
                    .map_err(|error| throw_bridge_error(&ctx, &error))?;
                let (width, height, mime_type) =
                    image_dimensions(&bytes).map_err(|error| throw_bridge_error(&ctx, &error))?;
                control
                    .check()
                    .map_err(|error| throw_bridge_error(&ctx, &error))?;
                output
                    .lock()
                    .expect("cell output")
                    .image(JsImage {
                        bytes: bytes.into(),
                        provenance: None,
                        mime_type,
                        metadata: serde_json::json!({"width":width,"height":height}),
                    })
                    .map(|_| ())
                    .map_err(|error| throw_bridge_error(&ctx, &error))
            },
        )?,
    )?;
    Ok(())
}
