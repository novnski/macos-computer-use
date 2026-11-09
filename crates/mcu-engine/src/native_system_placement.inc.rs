#[derive(Clone, Copy)]
struct SystemWindowPlacement {
    frame: WindowBounds,
    source: u32,
    target: u32,
    clamped: bool,
}

fn system_display_placement(
    row: &SystemWindow,
    destination: u32,
    displays: &[SystemDisplay],
) -> Result<SystemWindowPlacement, EngineError> {
    let target = displays
        .iter()
        .find(|display| display.display_id == destination)
        .ok_or_else(|| EngineError::Structured {
            code: "invalid_input".into(),
            message: "display_not_found; nothing was sent".into(),
            details: json!({"windowRefusal":"display_not_found"}),
        })?;
    let source = displays
        .iter()
        .find(|display| Some(display.display_id) == row.display_id)
        .or_else(|| {
            displays.iter().max_by(|a, b| {
                system_overlap(row.bounds, a.bounds)
                    .total_cmp(&system_overlap(row.bounds, b.bounds))
            })
        })
        .ok_or(EngineError::WindowNotFound)?;
    let from = desktop_visible_frame(source.display_id).unwrap_or(source.bounds);
    let visible = desktop_visible_frame(destination).unwrap_or(target.bounds);
    let mut width = row.bounds.width;
    let mut height = row.bounds.height;
    let mut clamped = false;
    if width > visible.width || height > visible.height {
        if row.resizable {
            width = width.min(visible.width);
            height = height.min(visible.height);
        } else {
            clamped = true;
        }
    }
    let fraction = |offset: f64, free: f64| {
        if free > 0.0 {
            (offset / free).clamp(0.0, 1.0)
        } else {
            0.0
        }
    };
    let x = visible.x
        + fraction(row.bounds.x - from.x, from.width - row.bounds.width)
            * (visible.width - width).max(0.0);
    let y = visible.y
        + fraction(row.bounds.y - from.y, from.height - row.bounds.height)
            * (visible.height - height).max(0.0);
    Ok(SystemWindowPlacement {
        frame: WindowBounds {
            x,
            y,
            width,
            height,
        },
        source: source.display_id,
        target: destination,
        clamped,
    })
}
