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

/// Documented `details.reason` for a user's block or never-capture refusal. `worker_ui_protected`
/// also maps to `consent_denied`, but it is no user choice, so it is read from the raw code.
pub fn reason(raw_code: &str, text: &str) -> Option<String> {
    match raw_code {
        "consent_denied" => Some("blocked_by_user".into()),
        "capture_excluded" => text
            .split_once("never-capture list (")
            .and_then(|(_, rest)| rest.split_once(')'))
            .map(|(reason, _)| reason.to_owned()),
        _ => None,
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
