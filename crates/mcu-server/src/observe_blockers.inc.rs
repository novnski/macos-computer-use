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
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    distractions: Vec<mcu_engine::Distraction>,
}

/// Classify the target's own sheets and modal windows from the snapshot's passive observation and
/// add the engine's protected, Settings and foreign blockers. The observation itself is not
/// returned, so button element IDs are dropped. Shared by `macos_blockers` and the probe tool.
fn blocker_report(mut snapshot: mcu_engine::BlockerSnapshot) -> PresentedBlockerReport {
    let (mut blockers, blocker_scan, distractions) =
        if let Some(observation) = snapshot.observation.take() {
            let mut blockers = mcu_engine::app_blockers(&observation);
            let mut observation = PresentedObservation::from(observation);
            blockers.append(&mut observation.native_blockers);
            (blockers, observation.blocker_scan, observation.distractions)
        } else {
            (snapshot.blockers, snapshot.blocker_scan, Vec::new())
        };
    for blocker in &mut blockers {
        blocker.button_element_ids.clear();
        blocker.close_button_element_id = None;
    }
    PresentedBlockerReport {
        target: snapshot.target,
        blocked: blockers.iter().any(|blocker| blocker.blocks_target),
        blockers,
        checked_at: snapshot.checked_at,
        window_names_readable: snapshot.window_names_readable,
        blocker_scan,
        distractions,
    }
}

fn present_blocker_snapshot(snapshot: mcu_engine::BlockerSnapshot) -> CallToolResult {
    let report = blocker_report(snapshot);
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

/// Production `macos_blockers` data: the same classified report as the probe tool.
pub(crate) fn blocker_report_data(snapshot: mcu_engine::BlockerSnapshot) -> serde_json::Value {
    serde_json::to_value(blocker_report(snapshot)).unwrap_or_else(|_| serde_json::json!({}))
}
