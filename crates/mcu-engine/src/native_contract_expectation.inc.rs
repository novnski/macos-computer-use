pub(super) fn contract_surfaces(
    pid: i32,
    control: &RequestControl,
) -> Result<Vec<serde_json::Value>, EngineError> {
    system_passive_read(control, Duration::from_secs(2), move |control| {
        let root = AXUIElement::application(pid);
        root.set_messaging_timeout(0.2)
            .map_err(|error| EngineError::AccessibilityRead(error.to_string()))?;
        let windows = root
            .windows()
            .map_err(|error| EngineError::AccessibilityRead(error.to_string()))?;
        let mut surfaces = Vec::new();
        for window in windows.iter().take(100) {
            control.check_before_dispatch()?;
            let _ = window.set_messaging_timeout(0.2);
            surfaces.push(window.clone());
            if let Ok(children) = window.children() {
                surfaces.extend(
                    children
                        .into_iter()
                        .take(100)
                        .filter(|child| child.role().ok().is_some_and(|role| role == "AXSheet"))
                        .map(|child| (*child).clone()),
                );
            }
        }
        Ok(surfaces.into_iter().map(|element| serde_json::json!({
            "id": stable_element_id(pid, &element),
            "role": element.role().ok().map(|value| value.to_string()),
            "subrole": element.subrole().ok().map(|value| value.to_string()),
            "title": element.title().ok().map(|value| value.to_string()).unwrap_or_default(),
        })).collect())
    })
}

pub(super) fn contract_element(
    id: &str,
    pid: i32,
    read_value: bool,
    control: &RequestControl,
) -> Result<serde_json::Value, EngineError> {
    let id = id.to_string();
    system_passive_read(control, Duration::from_millis(750), move |_control| {
        let element = STABLE_ELEMENT_IDS
            .get_or_init(|| Mutex::new(StableElementIds::default()))
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .entries
            .iter()
            .find(|(entry_pid, _, entry_id)| *entry_pid == pid && *entry_id == id)
            .map(|(_, element, _)| element.0.clone())
            .ok_or(EngineError::ElementNotObserved)?;
        let _ = element.set_messaging_timeout(0.2);
        let role = match element.role() {
            Ok(role) => Some(role),
            Err(accessibility::Error::Ax(code))
                if code == accessibility_sys::kAXErrorInvalidUIElement =>
            {
                None
            }
            Err(error) => return Err(EngineError::AccessibilityRead(error.to_string())),
        };
        let exists = role.is_some()
            && (ax_element_attribute(&element, "AXParent").is_some()
                || ax_element_attribute(&element, "AXWindow").is_some());
        let mut detail = serde_json::json!({"elementId":id,"exists":exists});
        if exists {
            detail["title"] = serde_json::json!(
                element
                    .title()
                    .ok()
                    .map(|value| value.to_string())
                    .unwrap_or_default()
            );
            if read_value {
                if !matches!(type_key_secure(&element), TypeSecureStatus::NonSecure) {
                    return Err(EngineError::AccessibilityRead(
                        "secure_expectation_unavailable".into(),
                    ));
                }
                detail["value"] = serde_json::json!(
                    element
                        .value()
                        .ok()
                        .and_then(scalar_value)
                        .unwrap_or_default()
                );
            }
        }
        Ok(detail)
    })
}
