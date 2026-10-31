//! Keep documented public error spellings; migration tools retain engine diagnostic names.
pub fn code(code: &str) -> &str {
    match code {
        "accessibility_not_allowed" => "accessibility_permission_required",
        "screen_recording_not_allowed" => "screen_recording_permission_required",
        "application_not_found" => "app_not_running",
        "application_ambiguous" => "ambiguous_app",
        "worker_ui_protected" => "consent_denied",
        _ => code,
    }
}

pub fn message(raw_code: &str, text: &str) -> String {
    let raw = format!("{raw_code}: ");
    let public = format!("{}: ", code(raw_code));
    let mut message = text;
    while let Some(rest) = message
        .strip_prefix(&raw)
        .or_else(|| message.strip_prefix(&public))
    {
        message = rest;
    }
    message.to_owned()
}
