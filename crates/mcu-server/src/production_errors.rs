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
