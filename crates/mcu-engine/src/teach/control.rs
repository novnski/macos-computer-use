use super::*;
impl LocalEngine {
    pub(crate) fn wait_teach_panel_closed(
        &self,
        id: &str,
        session: &str,
        control: &RequestControl,
    ) -> Result<(), EngineError> {
        let started = Instant::now();
        loop {
            control.check_before_dispatch()?;
            let closing = self
                .teach
                .panels
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                .get(id)
                .is_some_and(|p| p.request.session_id == session && !p.ui_closed);
            if !closing {
                return Ok(());
            }
            if started.elapsed() > Duration::from_secs(3) {
                return Err(fail(
                    "teach_cleanup_pending",
                    "The operator app has not acknowledged closing the instruction panel",
                ));
            }
            std::thread::sleep(Duration::from_millis(10));
        }
    }
    pub fn acknowledge_teach_panel_closed(&self, id: &str, session: &str) -> bool {
        let mut panels = self
            .teach
            .panels
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let Some(panel) = panels
            .get_mut(id)
            .filter(|p| p.request.session_id == session && p.answer.is_some())
        else {
            return false;
        };
        panel.ui_closed = true;
        if panel.consumed {
            panels.remove(id);
        }
        drop(panels);
        self.refresh_presentation();
        self.session_cleanup_changed(session);
        true
    }
    /// Actual native UI readback, supplied only by the operator app after the panel is visible.
    pub fn report_teach_panel_presentation(
        &self,
        id: &str,
        session: &str,
        presentation: Value,
    ) -> bool {
        let valid = |value: &Value| {
            serde_json::from_value::<ElementFrame>(value.clone())
                .ok()
                .is_some_and(|f| {
                    [f.x, f.y, f.width, f.height].iter().all(|n| n.is_finite())
                        && f.width > 0.0
                        && f.height > 0.0
                })
        };
        if !valid(&presentation["panel"]["frame"])
            || !valid(&presentation["buttons"]["next"])
            || !valid(&presentation["buttons"]["exit"])
        {
            return false;
        }
        let mut panels = self
            .teach
            .panels
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let Some(panel) = panels
            .get_mut(id)
            .filter(|p| p.request.session_id == session && p.answer.is_none())
        else {
            return false;
        };
        panel.panel_key |= presentation["panelIsKey"] == true;
        panel.worker_active |= presentation["workerIsActive"] == true;
        if panel.presentation.is_none() {
            panel.started = Instant::now();
            panel.last_poll = Instant::now();
        }
        // The operator app reports on every presentation pass and that pass wakes on this signal.
        // Refreshing for an unchanged report would spin its main-thread loop and starve AppKit.
        let changed = panel.presentation.as_ref() != Some(&presentation);
        panel.presentation = Some(presentation);
        drop(panels);
        if changed {
            self.refresh_presentation();
        }
        true
    }
    pub(crate) fn teach_control(
        &self,
        args: Value,
        control: &RequestControl,
    ) -> Result<Value, EngineError> {
        match text(&args, "action") {
            "poll" => {
                let id = text(&args, "teachId");
                let result = self.poll_teach_panel(id, control.session_id())?;
                if result["state"] != "waiting" {
                    self.remove_teach_panel(id, control.session_id());
                    self.wait_teach_panel_closed(id, control.session_id(), control)?;
                }
                Ok(result)
            }
            "close" => {
                let id = text(&args, "teachId");
                let closed = self.answer_teach_panel(id, control.session_id(), "closed");
                self.remove_teach_panel(id, control.session_id());
                self.wait_teach_panel_closed(id, control.session_id(), control)?;
                Ok(json!({"closed":closed}))
            }
            "show" => {
                let app = text(&args, "app");
                if app.is_empty() {
                    return Err(fail("invalid_input", "teach_show requires an app"));
                }
                let explanation = text(&args, "explanation").trim();
                if explanation.is_empty()
                    || explanation.chars().count() > 2000
                    || ["title", "nextPreview"]
                        .iter()
                        .any(|k| text(&args, k).chars().count() > 2000)
                {
                    return Err(fail(
                        "invalid_teach_step",
                        "Invalid title, explanation or preview",
                    ));
                }
                let anchor: ElementFrame =
                    serde_json::from_value(args["anchor"].clone()).map_err(|_| {
                        fail(
                            "teach_anchor_not_found",
                            "A finite positive anchor frame is required",
                        )
                    })?;
                if ![anchor.x, anchor.y, anchor.width, anchor.height]
                    .iter()
                    .all(|n| n.is_finite())
                    || anchor.width < 1.0
                    || anchor.height < 1.0
                {
                    return Err(fail(
                        "teach_anchor_not_found",
                        "A finite positive anchor frame is required",
                    ));
                }
                let observed = self.guarded_observe(
                    ObserveOptions::bounded(AppTarget::Query { query: app.into() }, 2000, 32),
                    control,
                )?;
                let matching = observed
                    .windows
                    .iter()
                    .filter(|w| {
                        args["windowId"]
                            .as_u64()
                            .is_none_or(|id| u64::from(w.window_id) == id)
                            && w.on_screen
                            && anchor.x + anchor.width >= w.bounds.x
                            && anchor.y + anchor.height >= w.bounds.y
                            && anchor.x <= w.bounds.x + w.bounds.width
                            && anchor.y <= w.bounds.y + w.bounds.height
                    })
                    .collect::<Vec<_>>();
                if matching.is_empty() {
                    return Err(fail(
                        "teach_anchor_offscreen",
                        "Anchor does not intersect a visible window of the selected app",
                    ));
                }
                self.observation_store().retire(&observed.observation_id);
                self.show_teach_panel(
                    TeachPanelRequest {
                        id: Uuid::new_v4().to_string(),
                        session_id: control.session_id().into(),
                        app_pid: observed.app.pid,
                        anchor,
                        window_id: args["windowId"]
                            .as_u64()
                            .and_then(|n| u32::try_from(n).ok())
                            .or_else(|| matching.first().map(|w| w.window_id)),
                        highlight: super::super::saved_workflow::flag(&args, "highlight", true),
                        title: text(&args, "title").into(),
                        explanation: explanation.into(),
                        next_preview: text(&args, "nextPreview").into(),
                        step: text(&args, "step").into(),
                        next_label: args["nextLabel"].as_str().unwrap_or("Next").into(),
                        exit_label: args["exitLabel"].as_str().unwrap_or("Exit").into(),
                        timeout_ms: number(&args, "timeoutMs", 600000).clamp(1000, 3600000),
                        kind: if args["kind"] == "demonstration" {
                            "demonstration"
                        } else {
                            "teach"
                        }
                        .into(),
                    },
                    control,
                )
            }
            _ => Err(fail("invalid_input", "Unknown teach control action")),
        }
    }
}
