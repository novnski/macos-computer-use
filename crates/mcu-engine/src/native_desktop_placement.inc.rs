// Same public geometry/activity policy as native/Placement.swift. No window is moved here.
fn desktop_placement_choice(
    displays: &[DesktopValue],
    windows: &[DesktopValue],
    spaces: &DesktopValue,
    focus: Option<u32>,
    pointer_display: Option<u32>,
    desk: Option<u32>,
    agent_pids: &HashSet<i32>,
) -> (Option<u32>, DesktopValue) {
    let mut candidates = Vec::new();
    for display in displays {
        let Some(id) = display["displayId"]
            .as_u64()
            .and_then(|id| u32::try_from(id).ok())
        else {
            continue;
        };
        if Some(id) == focus || display["mirror"]["mirrorsDisplayId"].is_number() {
            continue;
        }
        let frame = if display["visibleFrame"].is_object() {
            &display["visibleFrame"]
        } else {
            &display["bounds"]
        };
        let x = frame["x"].as_f64().unwrap_or(0.0);
        let y = frame["y"].as_f64().unwrap_or(0.0);
        let width = frame["width"].as_f64().unwrap_or(0.0);
        let height = frame["height"].as_f64().unwrap_or(0.0);
        let area = width * height;
        let mut covered = 0.0;
        let mut count = 0;
        for window in windows {
            if window["onScreen"] != true
                || window["pid"]
                    .as_i64()
                    .is_some_and(|pid| agent_pids.contains(&(pid as i32)))
                || window["alpha"].as_f64().is_some_and(|alpha| alpha < 0.01)
            {
                continue;
            }
            let frame = &window["bounds"];
            let wx = frame["x"].as_f64().unwrap_or(0.0);
            let wy = frame["y"].as_f64().unwrap_or(0.0);
            let ww = frame["width"].as_f64().unwrap_or(0.0);
            let wh = frame["height"].as_f64().unwrap_or(0.0);
            let overlap = ((x + width).min(wx + ww) - x.max(wx)).max(0.0)
                * ((y + height).min(wy + wh) - y.max(wy)).max(0.0);
            if overlap > 0.0 {
                count += 1;
                covered += overlap;
            }
        }
        let coverage = if area > 0.0 {
            (covered / area).min(1.0)
        } else {
            1.0
        };
        let space = spaces["displays"]
            .as_array()
            .and_then(|rows| {
                rows.iter().find(|row| {
                    row["displayIds"]
                        .as_array()
                        .is_some_and(|ids| ids.contains(&json!(id)))
                })
            })
            .map(|row| &row["currentSpace"]);
        let shows_fullscreen = space.is_some_and(|space| space["fullScreen"] == true);
        let owner_is_agent = space
            .and_then(|space| space["ownerPid"].as_i64())
            .is_some_and(|pid| agent_pids.contains(&(pid as i32)));
        let fullscreen = shows_fullscreen && !owner_is_agent;
        let pointer = Some(id) == pointer_display;
        let score = coverage + f64::from(u8::from(pointer)) + f64::from(u8::from(fullscreen));
        candidates.push((id,score,count,area,json!({"displayId":id,"score":(score*1000.0).round()/1000.0,"coverage":(coverage*1000.0).round()/1000.0,"userWindows":count,"pointer":pointer,"fullScreenSpace":fullscreen,"showsFullScreenSpace":shows_fullscreen})));
    }
    candidates.sort_by(|a, b| {
        a.1.total_cmp(&b.1)
            .then_with(|| a.2.cmp(&b.2))
            .then_with(|| b.3.total_cmp(&a.3))
            .then_with(|| a.0.cmp(&b.0))
    });
    let preferred = desk.filter(|desk| candidates.iter().any(|candidate| candidate.0 == *desk));
    let agent = preferred.or_else(|| candidates.first().map(|candidate| candidate.0));
    let hidden = agent.is_some_and(|agent| {
        candidates
            .iter()
            .any(|candidate| candidate.0 == agent && candidate.4["showsFullScreenSpace"] == true)
    });
    let reason = if preferred.is_some() {
        "agent_desk"
    } else if candidates.is_empty() {
        "single_display"
    } else if candidates.len() == 1 {
        "only_other_display"
    } else {
        "least_user_activity"
    };
    (
        agent,
        json!({"reason":reason,"candidates":candidates.into_iter().map(|candidate|candidate.4).collect::<Vec<_>>(),"hiddenSpace":hidden}),
    )
}
