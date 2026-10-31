#[derive(Clone)]
struct FullscreenFrame {
    identity: AppIdentity,
    bounds: WindowBounds,
    displays: Vec<SystemDisplay>,
}
type FullscreenFrameKey = (i32, String, u32);
static FULLSCREEN_FRAMES: OnceLock<Mutex<HashMap<FullscreenFrameKey, FullscreenFrame>>> =
    OnceLock::new();

fn fullscreen_frame_key(
    identity: &AppIdentity,
    window: &SystemWindow,
) -> Option<FullscreenFrameKey> {
    Some((identity.app.pid, window.id.clone(), window.window_id?))
}

fn remember_fullscreen_frame(
    identity: &AppIdentity,
    window: &SystemWindow,
    displays: &[SystemDisplay],
) {
    let Some(key) = fullscreen_frame_key(identity, window) else {
        return;
    };
    let mut frames = FULLSCREEN_FRAMES
        .get_or_init(|| Mutex::new(HashMap::new()))
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    if frames.len() >= 128 && !frames.contains_key(&key) {
        if let Some(key) = frames.keys().next().cloned() {
            frames.remove(&key);
        }
    }
    frames.insert(
        key,
        FullscreenFrame {
            identity: identity.clone(),
            bounds: window.bounds,
            displays: displays.to_vec(),
        },
    );
}

fn restore_fullscreen_frame(
    identity: &AppIdentity,
    before: &SystemWindow,
    current: Option<&SystemWindow>,
    displays: &[SystemDisplay],
    control: &RequestControl,
    checkpoint: &impl Fn() -> Result<(), EngineError>,
) -> Result<Option<bool>, EngineError> {
    let Some(key) = fullscreen_frame_key(identity, before) else {
        return Ok(None);
    };
    let saved = FULLSCREEN_FRAMES
        .get_or_init(|| Mutex::new(HashMap::new()))
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
        .remove(&key);
    let Some(saved) = saved else {
        return Ok(None);
    };
    if saved.identity.app.bundle_id != identity.app.bundle_id
        || saved.identity.app.name != identity.app.name
        || saved.identity.executable != identity.executable
        || saved.identity.launched_at != identity.launched_at
        || saved.displays != displays
    {
        return Ok(Some(false));
    }
    let Some(current) = current else {
        return Ok(Some(false));
    };
    if system_bounds_equal(current.bounds, saved.bounds) {
        return Ok(Some(true));
    }
    if current.full_screen != Some(false) || !current.actionable {
        return Ok(Some(false));
    }
    let (rows, elements, truncated) = system_windows(identity.app.pid, control)?;
    if truncated {
        return Ok(Some(false));
    }
    let Some(index) = rows.iter().position(|window| {
        window.id == current.id
            && window.window_id == current.window_id
            && system_bounds_equal(window.bounds, current.bounds)
    }) else {
        return Ok(Some(false));
    };
    let element = &elements[index];
    let action = SystemAction::SetFrame {
        window_id: current.id.clone(),
        x: Some(saved.bounds.x),
        y: Some(saved.bounds.y),
        width: Some(saved.bounds.width),
        height: Some(saved.bounds.height),
    };
    let requested = system_window_request(current, &action, displays)?;
    checkpoint().map_err(|error| EngineError::SystemOutcomeUnknown(error.code().into()))?;
    system_dispatch_window(element, current, requested, &action, checkpoint)?;
    let deadline = Instant::now() + Duration::from_millis(1500);
    loop {
        checkpoint().map_err(|error| EngineError::SystemOutcomeUnknown(error.code().into()))?;
        let (windows, _, truncated) = system_windows(identity.app.pid, control)?;
        if !truncated
            && windows.iter().any(|window| {
                window.id == current.id
                    && window.window_id == current.window_id
                    && system_bounds_equal(window.bounds, requested)
            })
        {
            return Ok(Some(true));
        }
        if Instant::now() >= deadline {
            return Ok(Some(false));
        }
        std::thread::sleep(Duration::from_millis(30));
    }
}
