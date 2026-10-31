use super::*;
impl LocalEngine {
    pub(crate) fn teach_anchor(
        &self,
        app: &str,
        anchor: &Value,
        control: &RequestControl,
    ) -> Result<(Observation, ElementFrame, Option<u32>, bool, String), EngineError> {
        let observation = self.guarded_observe(
            ObserveOptions::bounded(AppTarget::Query { query: app.into() }, 2000, 32),
            control,
        )?;
        let wanted = anchor.get("window");
        let windows = observation
            .windows
            .iter()
            .filter(|w| {
                wanted.is_none_or(|v| {
                    v.as_u64() == Some(w.window_id as u64) || v.as_str() == Some(w.title.as_str())
                })
            })
            .collect::<Vec<_>>();
        let element = if let Some(target) = anchor.get("target") {
            match saved_workflow::resolve::select(&observation, target, None) {
                Ok((r, _, _, _, _)) => Some(r),
                Err(e) => {
                    return Err(fail(
                        if e.code() == "target_ambiguous" {
                            "teach_anchor_ambiguous"
                        } else {
                            "teach_anchor_not_found"
                        },
                        &e.to_string(),
                    ));
                }
            }
        } else if let Some(id) = anchor["elementId"].as_str() {
            Some(
                observation
                    .elements
                    .iter()
                    .find(|r| r.id == id)
                    .cloned()
                    .ok_or_else(|| {
                        fail(
                            "teach_anchor_not_found",
                            "Element is absent from the fresh observation",
                        )
                    })?,
            )
        } else {
            None
        };
        let (frame, window_id, highlight, source) = if let Some(row) = element {
            let frame = row
                .frame
                .filter(|f| f.width >= 1.0 && f.height >= 1.0)
                .ok_or_else(|| {
                    fail(
                        "teach_anchor_not_found",
                        "The anchor element has no visible frame",
                    )
                })?;
            let window = observation
                .windows
                .iter()
                .find(|w| contains(w.bounds, frame));
            if window.is_none_or(|w| !w.on_screen) {
                return Err(fail(
                    "teach_anchor_offscreen",
                    "The anchor is not in a visible app window",
                ));
            }
            (
                frame,
                window.map(|w| w.window_id),
                true,
                if anchor.get("target").is_some() {
                    "target"
                } else {
                    "element"
                }
                .into(),
            )
        } else {
            let [window] = windows.as_slice() else {
                return Err(fail(
                    "teach_region_invalid",
                    "Pass a unique window title or id for this anchor",
                ));
            };
            if !window.on_screen {
                return Err(fail(
                    "teach_anchor_offscreen",
                    "The anchor window is offscreen",
                ));
            }
            if let Some(region) = anchor.get("region") {
                let get = |key| {
                    region[key]
                        .as_f64()
                        .filter(|v| v.is_finite())
                        .ok_or_else(|| {
                            fail(
                                "teach_region_invalid",
                                "Region fields must be finite numbers",
                            )
                        })
                };
                let frame = ElementFrame {
                    x: get("x")?,
                    y: get("y")?,
                    width: get("width")?,
                    height: get("height")?,
                };
                if frame.x < 0.0
                    || frame.y < 0.0
                    || frame.width < 1.0
                    || frame.height < 1.0
                    || frame.x + frame.width > window.bounds.width + 0.5
                    || frame.y + frame.height > window.bounds.height + 0.5
                {
                    return Err(fail(
                        "teach_region_invalid",
                        "Region must lie inside the chosen window",
                    ));
                }
                (
                    ElementFrame {
                        x: window.bounds.x + frame.x,
                        y: window.bounds.y + frame.y,
                        ..frame
                    },
                    Some(window.window_id),
                    true,
                    "region".into(),
                )
            } else {
                (
                    ElementFrame {
                        x: window.bounds.x,
                        y: window.bounds.y,
                        width: window.bounds.width,
                        height: window.bounds.height,
                    },
                    Some(window.window_id),
                    false,
                    "window".into(),
                )
            }
        };
        Ok((observation, frame, window_id, highlight, source))
    }
}
fn contains(window: WindowBounds, frame: ElementFrame) -> bool {
    frame.x + frame.width / 2.0 >= window.x
        && frame.y + frame.height / 2.0 >= window.y
        && frame.x + frame.width / 2.0 <= window.x + window.width
        && frame.y + frame.height / 2.0 <= window.y + window.height
}
