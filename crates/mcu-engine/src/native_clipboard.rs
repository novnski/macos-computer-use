use crate::{
    ClipboardEntry, ClipboardItem, ClipboardOperation, ClipboardResult, EngineError, RequestControl,
};
use base64::Engine as _;
use core_foundation::{base::TCFType, string::CFString};
use objc2::{rc::Retained, runtime::ProtocolObject};
use objc2_app_kit::{
    NSPasteboard, NSPasteboardAccessBehavior, NSPasteboardItem, NSPasteboardWriting,
};
use objc2_foundation::{NSArray, NSData, NSString};
use std::collections::HashSet;

const CONTENT_LIMIT: usize = 16 * 1024 * 1024;
const ENCODED_LIMIT: usize = 12 * 1024 * 1024;
const NATIVE_PREFIX: &str = "application/x-macos-computer-use-uti-";

#[link(name = "CoreServices", kind = "framework")]
unsafe extern "C" {
    fn UTTypeCreatePreferredIdentifierForTag(
        class: core_foundation_sys::string::CFStringRef,
        tag: core_foundation_sys::string::CFStringRef,
        conforming: core_foundation_sys::string::CFStringRef,
    ) -> core_foundation_sys::string::CFStringRef;
    fn UTTypeCopyPreferredTagWithClass(
        kind: core_foundation_sys::string::CFStringRef,
        class: core_foundation_sys::string::CFStringRef,
    ) -> core_foundation_sys::string::CFStringRef;
    static kUTTagClassMIMEType: core_foundation_sys::string::CFStringRef;
}

fn invalid(reason: &str) -> EngineError {
    let code = if reason.contains("exceeds")
        || reason.contains("too many")
        || reason.contains("more than")
    {
        "clipboard_too_large"
    } else if reason == "clipboard_unreadable" {
        "clipboard_unreadable"
    } else if reason == "clipboard_changed_during_read" {
        "clipboard_changed"
    } else {
        "clipboard_invalid"
    };
    EngineError::Remote {
        code: code.into(),
        message: reason.into(),
        outcome: mcu_protocol::Outcome::Refused,
    }
}

fn native_mime(kind: &str) -> String {
    let encoded = kind
        .as_bytes()
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect::<String>();
    format!("{NATIVE_PREFIX}{encoded}")
}

fn mime(kind: &str) -> String {
    match kind {
        "public.utf8-plain-text" => "text/plain".into(),
        "public.html" => "text/html".into(),
        _ => {
            let kind_cf = CFString::new(kind);
            let value = unsafe {
                UTTypeCopyPreferredTagWithClass(kind_cf.as_concrete_TypeRef(), kUTTagClassMIMEType)
            };
            if value.is_null() {
                native_mime(kind)
            } else {
                unsafe { CFString::wrap_under_create_rule(value) }.to_string()
            }
        }
    }
}

/// The pasteboard type (UTI) a MIME entry is written as, for paste results.
pub(crate) fn pasteboard_type(mime: &str) -> Result<String, EngineError> {
    kind(mime)
}

fn kind(mime: &str) -> Result<String, EngineError> {
    if mime.is_empty() || mime.len() > 4096 {
        return Err(invalid("invalid MIME type"));
    }
    if let Some(encoded) = mime.strip_prefix(NATIVE_PREFIX) {
        if encoded.len() % 2 != 0 || encoded.len() >= 4096 {
            return Err(invalid("invalid native type"));
        }
        let bytes = (0..encoded.len())
            .step_by(2)
            .map(|index| {
                encoded
                    .get(index..index + 2)
                    .ok_or_else(|| invalid("invalid native type"))
                    .and_then(|hex| {
                        u8::from_str_radix(hex, 16).map_err(|_| invalid("invalid native type"))
                    })
            })
            .collect::<Result<Vec<_>, _>>()?;
        let name = String::from_utf8(bytes).map_err(|_| invalid("native type must be UTF-8"))?;
        if name.is_empty() || name.contains('\0') {
            return Err(invalid("invalid native type"));
        }
        return Ok(name);
    }
    match mime {
        "text/plain" => Ok("public.utf8-plain-text".into()),
        "text/html" => Ok("public.html".into()),
        _ => {
            let mime_cf = CFString::new(mime);
            let value = unsafe {
                UTTypeCreatePreferredIdentifierForTag(
                    kUTTagClassMIMEType,
                    mime_cf.as_concrete_TypeRef(),
                    std::ptr::null(),
                )
            };
            Ok(if value.is_null() {
                mime.into()
            } else {
                unsafe { CFString::wrap_under_create_rule(value) }.to_string()
            })
        }
    }
}

fn public_access_behavior(clipboard: &NSPasteboard) -> Option<NSPasteboardAccessBehavior> {
    let version = objc2_foundation::NSProcessInfo::processInfo().operatingSystemVersion();
    if version.majorVersion < 15 || version.majorVersion == 15 && version.minorVersion < 4 {
        return None;
    }
    let available: bool =
        unsafe { objc2::msg_send![clipboard, respondsToSelector: objc2::sel!(accessBehavior)] };
    available.then(|| clipboard.accessBehavior())
}

pub(crate) fn refuse_denied(clipboard: &NSPasteboard) -> Result<(), EngineError> {
    if public_access_behavior(clipboard) == Some(NSPasteboardAccessBehavior::AlwaysDeny)
        && clipboard.types().is_some_and(|types| !types.is_empty())
    {
        return Err(EngineError::Remote {
            code: "clipboard_access_denied".into(),
            message: "Allow Paste from Other Apps in System Settings".into(),
            outcome: mcu_protocol::Outcome::Refused,
        });
    }
    Ok(())
}

/// Reads only the process's public pasteboard access setting. Never asks for types or content.
pub(crate) fn privacy_status() -> serde_json::Value {
    let board = NSPasteboard::generalPasteboard();
    let Some(setting) = public_access_behavior(&board) else {
        return serde_json::json!({"available":false,"behavior":"not_applicable","raw":null,"programmaticReads":"allowed"});
    };
    let raw = setting.0;
    let (behavior, reads) = match raw {
        0 => ("default", "system_default"),
        1 => ("ask", "prompt"),
        2 => ("always_allow", "allowed"),
        3 => ("always_deny", "denied"),
        _ => ("unknown", "unknown"),
    };
    let mut status = serde_json::json!({"available":true,"behavior":behavior,"raw":raw,"programmaticReads":reads,"settingsPane":"Privacy_Pasteboard","settingsURL":"x-apple.systempreferences:com.apple.preference.security?Privacy_Pasteboard"});
    if raw == 0 {
        status["note"] = serde_json::json!(
            "macOS Computer Use Worker has not triggered a paste alert, so System Settings does not list it yet."
        );
    }
    status
}

pub(crate) fn read(
    clipboard: &NSPasteboard,
    control: &RequestControl,
) -> Result<Vec<ClipboardItem>, EngineError> {
    refuse_denied(clipboard)?;
    let before = clipboard.changeCount();
    let mut total = 0usize;
    let mut output = Vec::new();
    if let Some(items) = clipboard.pasteboardItems() {
        if items.len() > 16 {
            return Err(invalid("more than 16 items"));
        }
        for item in items.iter() {
            control.check_before_dispatch()?;
            let mut entries = Vec::new();
            let mut seen = HashSet::new();
            let types = item.types();
            if types.len() > 256 {
                return Err(invalid("too many representations"));
            }
            for native in types.iter() {
                let data = item
                    .dataForType(&native)
                    .ok_or_else(|| invalid("clipboard_unreadable"))?;
                total = total.saturating_add(data.len());
                if total > CONTENT_LIMIT {
                    return Err(invalid("clipboard exceeds 16 MiB"));
                }
                let name = native.to_string();
                let preferred = mime(&name);
                let mime_type = if seen.insert(preferred.clone()) {
                    preferred
                } else {
                    native_mime(&name)
                };
                let bytes = data.to_vec();
                let (text, encoded) = if mime_type.starts_with("text/") {
                    match String::from_utf8(bytes) {
                        Ok(text) => (Some(text), None),
                        Err(error) => (
                            None,
                            Some(
                                base64::engine::general_purpose::STANDARD
                                    .encode(error.into_bytes()),
                            ),
                        ),
                    }
                } else {
                    (
                        None,
                        Some(base64::engine::general_purpose::STANDARD.encode(bytes)),
                    )
                };
                entries.push(ClipboardEntry {
                    mime_type,
                    text,
                    base64: encoded,
                });
            }
            output.push(ClipboardItem { entries });
        }
    }
    if clipboard.changeCount() != before {
        return Err(invalid("clipboard_changed_during_read"));
    }
    if serde_json::to_vec(&output)
        .map_err(|_| invalid("cannot encode clipboard"))?
        .len()
        > ENCODED_LIMIT
    {
        return Err(invalid("encoded clipboard exceeds 12 MiB"));
    }
    Ok(output)
}

pub(crate) fn prepare(
    items: &[ClipboardItem],
) -> Result<Vec<Retained<NSPasteboardItem>>, EngineError> {
    if items.len() > 16 {
        return Err(invalid("expected up to 16 items"));
    }
    if serde_json::to_vec(items)
        .map_err(|_| invalid("cannot encode clipboard"))?
        .len()
        > 24 * 1024 * 1024
    {
        return Err(invalid("clipboard request exceeds 24 MiB"));
    }
    let mut total = 0usize;
    let mut prepared = Vec::new();
    for item in items {
        if item.entries.is_empty() || item.entries.len() > 256 {
            return Err(invalid("item requires 1 through 256 entries"));
        }
        let object = NSPasteboardItem::new();
        let mut seen = HashSet::new();
        for entry in &item.entries {
            let name = kind(&entry.mime_type)?;
            if !seen.insert(name.clone()) {
                return Err(invalid("duplicate representation"));
            }
            let bytes = match (&entry.text, &entry.base64) {
                (Some(text), None) => text.as_bytes().to_vec(),
                (None, Some(encoded)) => base64::engine::general_purpose::STANDARD
                    .decode(encoded)
                    .map_err(|_| invalid("invalid base64"))?,
                _ => return Err(invalid("provide exactly one text or base64 value")),
            };
            total = total.saturating_add(bytes.len());
            if total > CONTENT_LIMIT {
                return Err(invalid("clipboard exceeds 16 MiB"));
            }
            let data = NSData::with_bytes(&bytes);
            if !object.setData_forType(&data, &NSString::from_str(&name)) {
                return Err(invalid("cannot prepare representation"));
            }
        }
        prepared.push(object);
    }
    Ok(prepared)
}

pub(crate) fn write(
    clipboard: &NSPasteboard,
    prepared: &[Retained<NSPasteboardItem>],
    control: &RequestControl,
) -> Result<isize, EngineError> {
    control.check_before_dispatch()?;
    clipboard.clearContents();
    let objects = prepared
        .iter()
        .map(|item| ProtocolObject::<dyn NSPasteboardWriting>::from_ref(&**item))
        .collect::<Vec<_>>();
    let objects = NSArray::from_slice(&objects);
    if !prepared.is_empty() && !clipboard.writeObjects(&objects) {
        return Err(EngineError::SystemOutcomeUnknown(
            "clipboard_write_failed".into(),
        ));
    }
    control
        .check_after_dispatch()
        .map_err(|error| EngineError::SystemOutcomeUnknown(error.code().into()))?;
    Ok(clipboard.changeCount())
}

pub(crate) fn perform(
    operation: &ClipboardOperation,
    control: &RequestControl,
) -> Result<ClipboardResult, EngineError> {
    let clipboard = NSPasteboard::generalPasteboard();
    match operation {
        ClipboardOperation::Read => Ok(ClipboardResult {
            items: Some(read(&clipboard, control)?),
            text: None,
            identity: None,
        }),
        ClipboardOperation::ReadText => {
            refuse_denied(&clipboard)?;
            let text = clipboard
                .stringForType(&NSString::from_str("public.utf8-plain-text"))
                .map(|text| text.to_string())
                .unwrap_or_default();
            if text.len() > CONTENT_LIMIT {
                return Err(invalid("clipboard exceeds 16 MiB"));
            }
            control.check_before_dispatch()?;
            Ok(ClipboardResult {
                text: Some(text),
                items: None,
                identity: None,
            })
        }
        ClipboardOperation::Write { items } => {
            let objects = prepare(items)?;
            write(&clipboard, &objects, control)?;
            Ok(ClipboardResult::default())
        }
        ClipboardOperation::WriteText { text } => {
            let objects = prepare(&[ClipboardItem {
                entries: vec![ClipboardEntry {
                    mime_type: "text/plain".into(),
                    text: Some(text.clone()),
                    base64: None,
                }],
            }])?;
            write(&clipboard, &objects, control)?;
            Ok(ClipboardResult::default())
        }
    }
}
