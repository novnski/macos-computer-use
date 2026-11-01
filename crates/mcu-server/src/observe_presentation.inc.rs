#[derive(Clone, Copy, Debug, Default, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "snake_case")]
enum RustObserveFormat {
    #[default]
    Text,
    Json,
}

#[derive(Clone, Copy, Debug, Default, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "snake_case")]
enum RustObserveFilter {
    #[default]
    All,
    Interactive,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct PresentedObservation {
    observation_id: String,
    #[serde(default,skip_serializing_if="Vec::is_empty")]
    focus_guard_events:Vec<serde_json::Value>,
    observed_at: String,
    app: mcu_engine::RunningApplication,
    elements: Vec<PresentedElement>,
    windows: Vec<mcu_engine::ObservedWindow>,
    truncated: bool,
    /// Precise lifetime retained for native/action clients; production text uses whole seconds.
    expires_in_ms: u64,
    expires_in_seconds: u64,
    intervention: mcu_engine::InterventionStatus,
    elapsed_ms: f64,
    content_policy: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    blockers: Option<Vec<PresentedBlocker>>,
    #[serde(skip)]
    native_blockers: Vec<mcu_engine::Blocker>,
    #[serde(skip_serializing_if = "Option::is_none")]
    blocker_scan: Option<mcu_engine::BlockerScanStatus>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    distractions: Vec<mcu_engine::Distraction>,
    #[serde(skip_serializing_if = "Option::is_none")]
    app_unresponsive: Option<mcu_engine::AppUnresponsiveStatus>,
    #[serde(skip_serializing_if = "is_false")]
    truncated_by_time: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    web_accessibility: Option<mcu_engine::WebAccessibilityStatus>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct PresentedElement {
    element_id: String,
    role: String,
    title: String,
    value: String,
    description: String,
    actions: Vec<String>,
    depth: usize,
    secure: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    modal: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    parent: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    bounds: Option<mcu_engine::ElementFrame>,
    #[serde(skip_serializing_if = "Option::is_none")]
    enabled: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    focused: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    selected_text_range: Option<mcu_engine::TextRange>,
    #[serde(skip_serializing_if = "Option::is_none")]
    settable: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    subrole: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    identifier: Option<String>,
    child_count: usize,
}

fn is_false(value: &bool) -> bool {
    !*value
}

impl From<mcu_engine::Observation> for PresentedObservation {
    fn from(value: mcu_engine::Observation) -> Self {
        let native_blockers = value.native_blockers;
        Self {
            observation_id: value.observation_id,
            focus_guard_events:value.focus_guard_events,
            observed_at: value.observed_at,
            app: value.app,
            elements: value.elements.into_iter().map(PresentedElement::from).collect(),
            windows: value.windows,
            truncated: value.truncated,
            expires_in_ms: value.expires_in_ms,
            expires_in_seconds: value.expires_in_ms.div_ceil(1_000),
            intervention: value.intervention,
            elapsed_ms: value.elapsed_ms,
            content_policy: value.content_policy,
            blockers: None,
            native_blockers,
            blocker_scan: value.blocker_scan,
            distractions: value.distractions,
            app_unresponsive: value.app_unresponsive,
            truncated_by_time: value.truncated_by_time,
            web_accessibility: value.web_accessibility,
        }
    }
}

impl From<mcu_engine::ObservedElement> for PresentedElement {
    fn from(value: mcu_engine::ObservedElement) -> Self {
        Self {
            element_id: value.id,
            role: value.role.unwrap_or_default(),
            title: value.title.unwrap_or_default(),
            value: value.value.unwrap_or_default(),
            description: value.description.unwrap_or_default(),
            actions: value.actions,
            depth: value.depth,
            secure: value.secure,
            modal: value.modal,
            parent: value.parent_id,
            bounds: value.frame,
            enabled: value.enabled,
            focused: value.focused,
            selected_text_range: value.selected_text_range,
            settable: value.settable,
            subrole: value.subrole,
            identifier: value.identifier,
            child_count: value.child_count,
        }
    }
}

fn interactive_element(element: &PresentedElement) -> bool {
    const ANCHORS: &[&str] = &[
        "AXApplication",
        "AXWindow",
        "AXSheet",
        "AXDrawer",
        "AXPopover",
        "AXMenuBar",
        "AXMenu",
    ];
    const CONTROLS: &[&str] = &[
        "AXButton",
        "AXCheckBox",
        "AXRadioButton",
        "AXPopUpButton",
        "AXMenuButton",
        "AXComboBox",
        "AXTextField",
        "AXTextArea",
        "AXSearchField",
        "AXSlider",
        "AXIncrementor",
        "AXStepper",
        "AXLink",
        "AXMenuItem",
        "AXMenuBarItem",
        "AXDisclosureTriangle",
        "AXColorWell",
        "AXDateField",
        "AXRow",
        "AXTab",
        "AXDockItem",
    ];
    const ACTIONS: &[&str] = &[
        "AXPress",
        "AXConfirm",
        "AXPick",
        "AXIncrement",
        "AXDecrement",
        "AXOpen",
        "AXCancel",
    ];
    ANCHORS.contains(&element.role.as_str())
        || CONTROLS.contains(&element.role.as_str())
        || element
            .actions
            .iter()
            .any(|action| ACTIONS.contains(&action.as_str()))
        || element.focused == Some(true)
}

fn filtered_observation(
    observation: &PresentedObservation,
    filter: RustObserveFilter,
) -> PresentedObservation {
    let mut filtered = observation.clone();
    if matches!(filter, RustObserveFilter::Interactive) {
        filtered.elements.retain(interactive_element);
    }
    filtered
}

fn quoted(value: &str) -> String {
    const MAX_CHARS: usize = 500;
    let count = value.chars().count();
    let visible = value.chars().take(MAX_CHARS).collect::<String>();
    let encoded = serde_json::to_string(&visible).expect("string is JSON serializable");
    if count > MAX_CHARS {
        format!("{encoded}…(+{} chars)", count - MAX_CHARS)
    } else {
        encoded
    }
}

fn rounded(value: f64) -> i64 {
    value.round() as i64
}

fn element_line(element: &PresentedElement, depth: usize) -> String {
    let mut line = format!(
        "{}[{}] {}",
        "  ".repeat(depth),
        element.element_id,
        element.role
    );
    if !element.title.is_empty() {
        line.push_str(&format!(" {}", quoted(&element.title)));
    }
    if !element.description.is_empty() {
        line.push_str(&format!(" desc={}", quoted(&element.description)));
    }
    if !element.value.is_empty() {
        line.push_str(&format!(" value={}", quoted(&element.value)));
    }
    if !element.actions.is_empty() {
        line.push_str(&format!(" actions={}", element.actions.join(",")));
    }
    if let Some(bounds) = element.bounds {
        line.push_str(&format!(
            " @{},{} {}x{}",
            rounded(bounds.x),
            rounded(bounds.y),
            rounded(bounds.width),
            rounded(bounds.height)
        ));
    }
    if element.enabled == Some(false) {
        line.push_str(" disabled");
    }
    if element.focused == Some(true) {
        line.push_str(" focused");
    }
    if element.secure {
        line.push_str(" secure");
    }
    if let Some(selection) = element.selected_text_range {
        line.push_str(&format!(
            " selection={}+{}",
            selection.location, selection.length
        ));
    }
    line
}

fn observation_text(
    observation: &PresentedObservation,
    filter: RustObserveFilter,
) -> String {
    let bundle = observation.app.bundle_id.as_deref().unwrap_or_default();
    let mut lines = vec![format!(
        "{} ({bundle}, pid {}) observationId={}: one action within {} s",
        observation.app.name,
        observation.app.pid,
        observation.observation_id,
        observation.expires_in_seconds
    )];
    for window in &observation.windows {
        lines.push(format!(
            "window {} {} @{},{} {}x{}{}",
            window.window_id,
            quoted(&window.title),
            rounded(window.bounds.x),
            rounded(window.bounds.y),
            rounded(window.bounds.width),
            rounded(window.bounds.height),
            if window.on_screen { "" } else { " offscreen" }
        ));
    }
    if let Some(blockers) = &observation.blockers {
        lines.extend(blocker_lines(observation, blockers));
    }
    if !observation.distractions.is_empty() {
        lines.extend(distraction_lines(&observation.distractions));
    }
    match filter {
        RustObserveFilter::All => {
            lines.extend(
                observation
                    .elements
                    .iter()
                    .map(|element| element_line(element, element.depth)),
            );
        }
        RustObserveFilter::Interactive => {
            let kept = observation
                .elements
                .iter()
                .filter(|element| interactive_element(element))
                .collect::<Vec<_>>();
            let by_id = observation
                .elements
                .iter()
                .map(|element| (element.element_id.as_str(), element))
                .collect::<std::collections::HashMap<_, _>>();
            let kept_ids = kept
                .iter()
                .map(|element| element.element_id.as_str())
                .collect::<std::collections::HashSet<_>>();
            lines.push(format!(
                "interactive elements ({} of {}):",
                kept.len(),
                observation.elements.len()
            ));
            for element in kept {
                let mut depth = 0;
                let mut parent = element.parent.as_deref();
                while let Some(parent_id) = parent {
                    if kept_ids.contains(parent_id) {
                        depth += 1;
                    }
                    parent = by_id.get(parent_id).and_then(|value| value.parent.as_deref());
                }
                lines.push(element_line(element, depth));
            }
        }
    }
    if let Some(unresponsive) = observation.app_unresponsive {
        lines.push(format!(
            "[The app did not answer {} Accessibility reads: the elements it did not answer are missing{}. It may be busy; wait, then observe again (mcu_rust_screenshot still shows it).]",
            unresponsive.timed_out_reads,
            if unresponsive.stopped {
                " and the read stopped"
            } else {
                ""
            }
        ));
    } else if observation.truncated {
        lines.push(
            "[Tree truncated by limit, depth or time; raise limit/depth or use an interactive filter.]"
                .to_string(),
        );
    }
    if !observation.intervention.available {
        lines.push("[App input monitor unavailable; actions are blocked.]".to_string());
    } else if observation.intervention.requires_requery {
        lines.push(format!(
            "[External input interrupted this app. Wait {} ms and observe again before acting.]",
            observation.intervention.quiet_remaining_ms
        ));
    }
    lines.join("\n")
}

fn distraction_lines(distractions: &[mcu_engine::Distraction]) -> Vec<String> {
    let mut lines = vec![format!(
        "possible distractions ({}; not blocking):",
        distractions.len()
    )];
    for item in distractions {
        let title = if item.title.is_empty() {
            String::new()
        } else {
            format!(" {}", quoted(&item.title))
        };
        lines.push(format!(
            "- {}{} ({} pid={}, window={}) appearedAfterLastAction={}{} overlapsTarget={} note={}",
            item.kind,
            title,
            item.owner_name,
            item.owner_pid,
            item.window_id
                .map_or_else(|| "?".to_string(), |value| value.to_string()),
            item.appeared_after_last_action,
            if item.flagged_earlier == Some(true) {
                " flaggedEarlier=true"
            } else {
                ""
            },
            item.overlaps_target,
            quoted(&item.note)
        ));
    }
    lines
}

fn compact_element(element: &PresentedElement) -> serde_json::Value {
    let mut row = serde_json::Map::from_iter([
        (
            "elementId".to_string(),
            serde_json::Value::String(element.element_id.clone()),
        ),
        (
            "role".to_string(),
            serde_json::Value::String(element.role.clone()),
        ),
    ]);
    macro_rules! string_field {
        ($name:literal, $value:expr) => {
            if !$value.is_empty() {
                row.insert($name.to_string(), serde_json::Value::String($value.clone()));
            }
        };
    }
    string_field!("title", element.title);
    string_field!("description", element.description);
    string_field!("value", element.value);
    if !element.actions.is_empty() {
        row.insert(
            "actions".to_string(),
            serde_json::to_value(&element.actions).expect("actions are JSON serializable"),
        );
    }
    if let Some(parent) = &element.parent {
        row.insert("parent".to_string(), serde_json::Value::String(parent.clone()));
    }
    if let Some(bounds) = element.bounds {
        row.insert(
            "bounds".to_string(),
            serde_json::json!({
                "x": (bounds.x * 10.0).round() / 10.0,
                "y": (bounds.y * 10.0).round() / 10.0,
                "width": (bounds.width * 10.0).round() / 10.0,
                "height": (bounds.height * 10.0).round() / 10.0,
            }),
        );
    }
    if element.enabled == Some(false) {
        row.insert("enabled".to_string(), serde_json::Value::Bool(false));
    }
    if element.focused == Some(true) {
        row.insert("focused".to_string(), serde_json::Value::Bool(true));
    }
    if element.secure {
        row.insert("secure".to_string(), serde_json::Value::Bool(true));
    }
    if let Some(selection) = element.selected_text_range {
        row.insert(
            "selectedTextRange".to_string(),
            serde_json::to_value(selection).expect("selection is JSON serializable"),
        );
    }
    serde_json::Value::Object(row)
}

fn present_observation(
    observation: mcu_engine::Observation,
    format: RustObserveFormat,
    filter: RustObserveFilter,
    include_blockers: bool,
) -> CallToolResult {
    let app_blockers = include_blockers.then(|| mcu_engine::app_blockers(&observation));
    let mut observation = PresentedObservation::from(observation);
    if let Some(mut blockers) = app_blockers {
        blockers.append(&mut observation.native_blockers);
        observation.blockers = Some(blockers);
    }
    let filtered = filtered_observation(&observation, filter);
    let structured = serde_json::json!({ "ok": true, "data": filtered });
    let text = match format {
        RustObserveFormat::Text => observation_text(&observation, filter),
        RustObserveFormat::Json => {
            let mut compact = serde_json::to_value(&filtered)
                .expect("presented observation is JSON serializable");
            compact["elements"] = serde_json::Value::Array(
                filtered.elements.iter().map(compact_element).collect(),
            );
            serde_json::json!({ "ok": true, "data": compact }).to_string()
        }
    };
    let mut result = CallToolResult::success(vec![ContentBlock::text(text)]);
    result.structured_content = Some(structured);
    result
}
