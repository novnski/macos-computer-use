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

fn image_bytes(value: Value<'_>) -> Result<Vec<u8>, JsError> {
    let invalid = || {
        JsError::new(
            "invalid_image",
            "emitImage accepts PNG bytes, a Uint8Array view, ArrayBuffer, or a PNG data URL",
        )
    };
    if let Some(text) = value.as_string() {
        let text = text.to_string().map_err(|_| invalid())?;
        let data = text
            .strip_prefix("data:image/png;base64,")
            .ok_or_else(invalid)?;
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

pub(crate) fn install<'js>(
    ctx: &Ctx<'js>,
    bridge: Arc<dyn JsBridge>,
    active: Arc<Mutex<Option<JsCallContext>>>,
    output: Arc<Mutex<Output>>,
) -> rquickjs::Result<()> {
    let capture_active = active.clone();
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
                        &JsError::new("output_limit", "capture exceeds 8 MiB"),
                    ));
                }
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
        "__mcuEmitImage",
        Function::new(
            ctx.clone(),
            move |ctx: Ctx<'js>, value: Value<'js>, mime: String| -> rquickjs::Result<()> {
                let control =
                    active_cell(&active).map_err(|error| throw_bridge_error(&ctx, &error))?;
                if mime != "image/png" {
                    return Err(throw_bridge_error(
                        &ctx,
                        &JsError::new(
                            "unsupported_image",
                            "this Rust image path currently supports PNG only",
                        ),
                    ));
                }
                let bytes = image_bytes(value).map_err(|error| throw_bridge_error(&ctx, &error))?;
                let (width, height) =
                    png_dimensions(&bytes).map_err(|error| throw_bridge_error(&ctx, &error))?;
                control
                    .check()
                    .map_err(|error| throw_bridge_error(&ctx, &error))?;
                output
                    .lock()
                    .expect("cell output")
                    .image(JsImage {
                        bytes,
                        mime_type: "image/png",
                        metadata: serde_json::json!({"width":width,"height":height}),
                    })
                    .map_err(|error| throw_bridge_error(&ctx, &error))
            },
        )?,
    )?;
    Ok(())
}
