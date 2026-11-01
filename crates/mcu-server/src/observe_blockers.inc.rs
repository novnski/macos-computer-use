type PresentedBlocker = mcu_engine::Blocker;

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
        let mut blockers = mcu_engine::app_blockers(&observation);
        let mut observation = PresentedObservation::from(observation);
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
