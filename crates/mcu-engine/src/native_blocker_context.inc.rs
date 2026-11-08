// Context a blocker snapshot adds to its passive observation: WindowServer ids for sheets, the
// Automation prompt on protected rows and the process names of remote views.

/// A sheet is its own WindowServer window but not an AX window, so the observation's window list
/// lacks it. Add the app's on-screen window whose bounds equal a sheet's frame, so the blocker
/// carries a window id (for `macos_screenshot {windowId}`). Only geometry is compared.
fn attach_sheet_windows(observation: &mut Observation, pid: i32) {
    let near = |a: f64, b: f64| (a - b).abs() < 2.0;
    let sheets = observation
        .elements
        .iter()
        .filter(|element| element.role.as_deref() == Some("AXSheet"))
        .filter_map(|element| element.frame)
        .filter(|sheet| {
            !observation
                .windows
                .iter()
                .any(|window| near(window.bounds.width, sheet.width) && near(window.bounds.height, sheet.height))
        })
        .collect::<Vec<_>>();
    if sheets.is_empty() {
        return;
    }
    let screen = blocker_screen_windows();
    for sheet in sheets {
        if let Some(window) = screen.iter().find(|window| {
            window.pid == pid
                && near(window.bounds.x, sheet.x)
                && near(window.bounds.y, sheet.y)
                && near(window.bounds.width, sheet.width)
                && near(window.bounds.height, sheet.height)
        }) {
            observation.windows.push(ObservedWindow {
                window_id: window.id,
                title: window.title.clone(),
                bounds: WindowBounds {
                    x: window.bounds.x,
                    y: window.bounds.y,
                    width: window.bounds.width,
                    height: window.bounds.height,
                },
                on_screen: true,
                match_strategy: "sheet".into(),
            });
        }
    }
}

/// A protected row that shows the Scripts helper's Automation prompt for this app says so. The
/// prompt's static text is matched transiently (structured_pending_prompt); no controls are read.
fn attach_automation_prompt(observation: &mut Observation, app: &RunningApplication) {
    if !observation.native_blockers.iter().any(|blocker| blocker.protected) {
        return;
    }
    let Some(prompt) = structured_pending_prompt(app) else {
        return;
    };
    let owner = prompt["owner"]["pid"].as_i64();
    for blocker in observation
        .native_blockers
        .iter_mut()
        .filter(|blocker| blocker.protected && owner == Some(i64::from(blocker.owner_pid)))
    {
        blocker.automation_prompt = Some(prompt.clone());
    }
}

/// Remote views name the process that draws them, once per process.
fn name_remote_owners(elements: &mut [ObservedElement]) {
    let mut names = HashMap::<i32, Option<String>>::new();
    for owner in elements.iter_mut().filter_map(|element| element.remote_owner.as_mut()) {
        owner.bundle_id = names
            .entry(owner.pid)
            .or_insert_with(|| {
                NSRunningApplication::runningApplicationWithProcessIdentifier(owner.pid)
                    .and_then(|native| native.bundleIdentifier())
                    .map(|bundle| bundle.to_string())
            })
            .clone();
    }
}
