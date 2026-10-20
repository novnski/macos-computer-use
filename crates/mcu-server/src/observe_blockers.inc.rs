type PresentedBlocker = mcu_engine::Blocker;

fn app_blockers(observation: &PresentedObservation) -> Vec<PresentedBlocker> {
    let by_id = observation
        .elements
        .iter()
        .map(|element| (element.element_id.as_str(), element))
        .collect::<std::collections::HashMap<_, _>>();
    observation
        .elements
        .iter()
        .filter(|element| {
            element.role == "AXSheet"
                || (element.role == "AXWindow" && element.modal == Some(true))
        })
        .map(|candidate| {
            let descendants = observation
                .elements
                .iter()
                .filter(|element| descendant_of(element, &candidate.element_id, &by_id))
                .collect::<Vec<_>>();
            let buttons = descendants
                .iter()
                .filter(|element| {
                    matches!(
                        element.role.as_str(),
                        "AXButton" | "AXPopUpButton" | "AXMenuButton"
                    )
                })
                .filter(|element| !element.title.is_empty())
                .take(12)
                .copied()
                .collect::<Vec<_>>();
            let mut texts = descendants
                .iter()
                .filter(|element| element.role == "AXStaticText")
                .filter_map(|element| {
                    let text = element.value.trim();
                    (!text.is_empty()).then(|| text.chars().take(300).collect::<String>())
                })
                .take(40)
                .collect::<Vec<_>>();
            let sheet = candidate.role == "AXSheet";
            let panel = candidate
                .identifier
                .as_deref()
                .is_some_and(|identifier| matches!(identifier, "open-panel" | "save-panel"));
            let style = if panel {
                "panel"
            } else if candidate.title.is_empty() && !texts.is_empty() && !buttons.is_empty() {
                "alert"
            } else {
                "custom"
            };
            let kind = if sheet {
                "app_sheet"
            } else if style == "alert" {
                "app_alert"
            } else if style == "panel" || candidate.title.is_empty() {
                "app_dialog"
            } else {
                "app_modal_window"
            };
            let mut title = candidate.title.chars().take(200).collect::<String>();
            if title.is_empty() && style == "alert" && !texts.is_empty() {
                title = texts.remove(0);
            }
            let message = bounded_message(&texts);
            let parent_window = parent_window(candidate, &by_id, observation);
            PresentedBlocker {
                kind: kind.to_string(),
                scope: if sheet { "window" } else { "app" }.to_string(),
                owner_bundle_id: observation.app.bundle_id.clone().unwrap_or_default(),
                owner_pid: observation.app.pid,
                owner_name: observation.app.name.clone(),
                window_id: window_id(candidate, observation),
                parent_window_id: parent_window
                    .and_then(|element| window_id(element, observation)),
                title,
                message,
                buttons: buttons
                    .iter()
                    .map(|element| element.title.chars().take(80).collect())
                    .collect(),
                button_element_ids: buttons
                    .iter()
                    .map(|element| element.element_id.clone())
                    .collect(),
                blocks_target: sheet || candidate.modal == Some(true),
                agent_may_dismiss: true,
                protected: false,
                reason: if sheet { "sheet_on_window" } else { "app_modal" }.to_string(),
                style: Some(style.to_string()),
                bounds: candidate.bounds,
                has_secure_field: descendants.iter().any(|element| element.secure),
                role: Some(candidate.role.clone()),
                subrole: candidate.subrole.clone(),
                layer: None,
                readable: true,
                text_truncated: false,
            }
        })
        .collect()
}

fn descendant_of(
    element: &PresentedElement,
    ancestor_id: &str,
    by_id: &std::collections::HashMap<&str, &PresentedElement>,
) -> bool {
    let mut parent = element.parent.as_deref();
    for _ in 0..64 {
        let Some(parent_id) = parent else {
            return false;
        };
        if parent_id == ancestor_id {
            return true;
        }
        parent = by_id
            .get(parent_id)
            .and_then(|value| value.parent.as_deref());
    }
    false
}

fn parent_window<'a>(
    candidate: &PresentedElement,
    by_id: &std::collections::HashMap<&str, &'a PresentedElement>,
    observation: &'a PresentedObservation,
) -> Option<&'a PresentedElement> {
    let mut parent = candidate.parent.as_deref();
    for _ in 0..64 {
        let parent_id = parent?;
        let element = *by_id.get(parent_id)?;
        if element.role == "AXWindow" {
            return Some(element);
        }
        parent = element.parent.as_deref();
    }
    candidate.bounds.and_then(|sheet| {
        observation.elements.iter().find(|element| {
            element.role == "AXWindow"
                && element.element_id != candidate.element_id
                && element.bounds.is_some_and(|window| contains(window, sheet))
        })
    })
}

fn contains(container: mcu_engine::ElementFrame, child: mcu_engine::ElementFrame) -> bool {
    child.x >= container.x - 2.0
        && child.y >= container.y - 2.0
        && child.x + child.width <= container.x + container.width + 2.0
        && child.y + child.height <= container.y + container.height + 2.0
}

fn window_id(element: &PresentedElement, observation: &PresentedObservation) -> Option<u32> {
    let bounds = element.bounds?;
    observation
        .windows
        .iter()
        .find(|window| {
            (bounds.width - window.bounds.width).abs() < 2.0
                && (bounds.height - window.bounds.height).abs() < 2.0
                && (element.title.is_empty() || window.title.is_empty() || element.title == window.title)
        })
        .map(|window| window.window_id)
}

fn bounded_message(texts: &[String]) -> String {
    let joined = texts.join("\n");
    joined.chars().take(600).collect()
}

fn blocker_lines(
    observation: &PresentedObservation,
    blockers: &[PresentedBlocker],
) -> Vec<String> {
    blocker_report_lines(&observation.app.name, blockers)
}

fn blocker_report_lines(target_name: &str, blockers: &[PresentedBlocker]) -> Vec<String> {
    if blockers.is_empty() {
        return vec![format!("No blocking UI for {target_name}.")];
    }
    let blocked = blockers.iter().any(|blocker| blocker.blocks_target);
    let mut lines = vec![format!(
        "Blocking UI for {target_name}{}:",
        if blocked { " (target is blocked)" } else { "" }
    )];
    for blocker in blockers {
        let title = if blocker.title.is_empty() {
            String::new()
        } else {
            format!(" {}", quoted(&blocker.title))
        };
        let buttons = if blocker.buttons.is_empty() {
            String::new()
        } else {
            format!(
                " buttons={}",
                blocker
                    .buttons
                    .iter()
                    .map(|button| quoted(button))
                    .collect::<Vec<_>>()
                    .join(",")
            )
        };
        let ids = if blocker.button_element_ids.is_empty() {
            String::new()
        } else {
            format!(" elementIds={}", blocker.button_element_ids.join(","))
        };
        let message = if blocker.message.is_empty() {
            String::new()
        } else {
            format!(" message={}", quoted(&blocker.message))
        };
        let protected = if blocker.agent_may_dismiss {
            ""
        } else {
            " [security/permission UI: never act on it; ask the user]"
        };
        lines.push(format!(
            "- {}{} ({} pid={}, window={}) blocksTarget={}{}{}{}{}",
            blocker.kind,
            title,
            blocker.owner_name,
            blocker.owner_pid,
            blocker
                .window_id
                .map_or_else(|| "?".to_string(), |value| value.to_string()),
            blocker.blocks_target,
            buttons,
            ids,
            message,
            protected
        ));
    }
    lines
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct PresentedBlockerReport {
    target: Option<mcu_engine::RunningApplication>,
    blockers: Vec<PresentedBlocker>,
    blocked: bool,
    checked_at: String,
    window_names_readable: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    blocker_scan: Option<mcu_engine::BlockerScanStatus>,
}

fn present_blocker_snapshot(mut snapshot: mcu_engine::BlockerSnapshot) -> CallToolResult {
    let (mut blockers, blocker_scan) = if let Some(observation) = snapshot.observation.take() {
        let mut observation = PresentedObservation::from(observation);
        let mut blockers = app_blockers(&observation);
        blockers.append(&mut observation.native_blockers);
        (blockers, observation.blocker_scan)
    } else {
        (snapshot.blockers, snapshot.blocker_scan)
    };
    for blocker in &mut blockers {
        blocker.button_element_ids.clear();
    }
    let report = PresentedBlockerReport {
        target: snapshot.target,
        blocked: blockers.iter().any(|blocker| blocker.blocks_target),
        blockers,
        checked_at: snapshot.checked_at,
        window_names_readable: snapshot.window_names_readable,
        blocker_scan,
    };
    let target_name = report
        .target
        .as_ref()
        .map_or("system", |target| target.name.as_str());
    let text = blocker_report_lines(target_name, &report.blockers).join("\n");
    let structured = serde_json::json!({ "ok": true, "data": &report });
    let mut result = CallToolResult::success(vec![ContentBlock::text(text)]);
    result.structured_content = Some(structured);
    result
}
