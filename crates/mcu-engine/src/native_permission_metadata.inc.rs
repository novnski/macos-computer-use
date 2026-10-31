/// Passive, inferred metadata only. No title text, AX read, capture or permission request escapes.
pub(super) fn screen_access_metadata(permissions: Permissions) -> serde_json::Value {
    let mut candidates = 0usize;
    let mut visible = false;
    let mut complete = true;
    if let Some(list) = create_window_list(
        kCGWindowListOptionOnScreenOnly | kCGWindowListExcludeDesktopElements,
        kCGNullWindowID,
    ) && let Some(rows) = create_description_from_array(list)
    {
        complete = rows.len() <= 4096;
        let owner = unsafe { CFString::wrap_under_get_rule(kCGWindowOwnerPID) };
        let layer = unsafe { CFString::wrap_under_get_rule(kCGWindowLayer) };
        let title = unsafe { CFString::wrap_under_get_rule(kCGWindowName) };
        for row in rows.iter().take(4096) {
            if dictionary_number(&row, &owner) == Some(i64::from(std::process::id()))
                || dictionary_number(&row, &layer) != Some(0)
            {
                continue;
            }
            candidates += 1;
            if dictionary_string(&row, &title).is_some_and(|name| !name.is_empty()) {
                visible = true;
                break;
            }
        }
    }
    let titles = if visible {
        "visible"
    } else if candidates > 0 && complete {
        "hidden"
    } else {
        "indeterminate"
    };
    let remote = NSProcessInfo::processInfo()
        .operatingSystemVersion()
        .majorVersion
        >= 15;
    let state = if permissions.screen_recording {
        "granted"
    } else if visible {
        if remote {
            "possibly_remote_desktop"
        } else {
            "unknown"
        }
    } else if candidates > 0 && complete {
        "missing"
    } else {
        "unknown"
    };
    serde_json::json!({"passive":true,"screenRecordingGrant":permissions.screen_recording,"windowTitles":titles,"evidence":"inferred","remoteDesktopPane":remote,"state":state})
}
