use super::*;
impl NativeUi {
    pub fn perform(&mut self, action: Action, cx: &mut App) {
        match action {
            Action::Page(page) => {
                self.show(page,true,cx);
                return;
            }
            Action::PickPage => return,
            Action::Occlusion => {
                self.rebuild();
                self.engine.refresh_presentation();
                return;
            }
            Action::Closed(generation) => {
                if generation!=self.window_generation{return;}
                self.window = None;
                self.delegate = None;
                self.targets.clear();
                self.table = None;
                self.table_view=None;
                self.engine.refresh_presentation();
                return;
            }
            Action::Refresh => {
                if self.checking || !self.visible() {
                    return;
                }
                self.checking = true;
                match crate::preferences::read() {
                    Ok(value) => {
                        self.settings = value;
                        self.publish(cx);
                    }
                    Err(e) => self.error = Some(e),
                }
                let journal = self.journal.clone();
                cx.background_executor()
                    .spawn(async move {
                        let _ = journal.reload();
                    })
                    .detach();
                match self.worker.request() {
                    Ok(receiver) => {
                        let engine = self.engine.clone();
                        let sender = self.sender.clone();
                        cx.background_executor()
                            .spawn(async move {
                                let status = receiver
                                    .recv_timeout(Duration::from_secs(5))
                                    .map_err(|_| "Status check timed out".to_owned())
                                    .and_then(|s| s);
                                let permissions = engine.operator_permissions();
                                let _ = sender.unbounded_send(Action::Status(Box::new(status), permissions));
                            })
                            .detach();
                    }
                    Err(e) => {
                        self.checking = false;
                        self.error = Some(e);
                    }
                }
            }
            Action::Status(result, permissions) => {
                self.checking = false;
                self.permissions = permissions;
                match *result {
                    Ok(status) => {
                        self.snapshot = status.native;
                        self.browsers = status.browsers;
                        self.stored_screen_grant = status.stored_screen_grant;
                        if let Some(granted) = self.stored_screen_grant {
                            self.engine.operator_note_screen_access_probe(granted);
                        }
                        self.error = None;
                    }
                    Err(e) => self.error = Some(e),
                }
            }
            Action::Notice(result) => {
                self.error = Some(match result {
                    Ok(text) => text,
                    Err(error) => error,
                })
            }
            Action::TeachAnswer(id, session, choice) => cx
                .update_global::<crate::teach_panels::TeachPanels, _>(|panels, _| {
                    panels.answer(&self.engine, &id, &session, &choice)
                }),
            Action::Setting(key, value) => self.save(&key, value, cx),
            Action::Pause => {
                let paused = self.engine.operator_overview().paused;
                self.engine.apply_operator_command(if paused {
                    OperatorCommand::Resume
                } else {
                    OperatorCommand::Pause
                });
            }
            Action::Stop => self.engine.apply_operator_command(OperatorCommand::StopAll),
            Action::StopTarget(key, name) => self
                .engine
                .apply_operator_command(OperatorCommand::StopTarget { key, name }),
            Action::Privacy(anchor) => cx.open_url(&format!(
                "x-apple.systempreferences:com.apple.preference.security?{anchor}"
            )),
            action @ (Action::ScreenRequest|Action::ScreenVerify) => {
                self.error = Some(
                    "A permission request is opening. Its answer is verified by a new status read."
                        .into(),
                );
                let engine = self.engine.clone();
                let sender = self.sender.clone();
                cx.background_executor()
                    .spawn(async move {
                        let result = if matches!(action,Action::ScreenVerify){engine.operator_verify_screen_access()}else{engine.operator_request_screen_access()};
                        let permissions = engine.operator_permissions();
                        let status = result.map_err(|e| e.to_string()).and_then(|_| {
                            engine
                                .snapshot(mcu_protocol::TraceContext::root())
                                .map(|native| crate::status::Status {
                                    native,
                                    browsers: Vec::new(),
                                    stored_screen_grant: crate::status::probe_screen_access().ok(),
                                })
                                .map_err(|e| e.to_string())
                        });
                        let _ = sender.unbounded_send(Action::Status(Box::new(status), permissions));
                    })
                    .detach();
            }
            Action::Restart => self.restart(cx),
            Action::Login(on) => self.error = crate::login::set(on).err(),
            Action::Sites => {
                let text = self.settings["blockedSites"]
                    .as_array()
                    .map(|a| {
                        a.iter()
                            .filter_map(Value::as_str)
                            .collect::<Vec<_>>()
                            .join("\n")
                    })
                    .unwrap_or_default();
                if let Some(window)=&self.window{self.error=crate::dialogs::text(&self.engine,window,self.sender.clone(),crate::dialogs::Edit::Sites,
                    "Blocked websites",
                    "One pattern per line: example.com, *.example.com, example.com/path.",
                    &text,
                ).err();}
            }
            Action::BlockApp(key, name, blocked) => {
                let mut rows = self.settings["blockedApps"]
                    .as_array()
                    .cloned()
                    .unwrap_or_default();
                rows.retain(|r| r["key"] != key);
                if blocked {
                    rows.push(json!({"key":key,"name":name}));
                }
                self.save("blockedApps", json!(rows), cx);
            }
            Action::NeverCapture(key, on) => {
                self.error = self
                    .engine
                    .operator_set_capture_excluded(&key, on)
                    .err()
                    .map(|e| e.to_string())
            }
            Action::Foreground(mode) => {
                self.engine
                    .apply_operator_command(OperatorCommand::SetForegroundPolicy {
                        mode,
                        idle_seconds: 30,
                    })
            }
            Action::Retention => {
                if let Some(window)=&self.window{self.error=crate::dialogs::text(&self.engine,window,self.sender.clone(),crate::dialogs::Edit::Retention,
                    "Activity retention",
                    "Keep activity for 1 to 365 days.",
                    &self.settings["maxAgeDays"].to_string(),
                ).err();}
            }
            Action::Filter => self.failed_only = !self.failed_only,
            Action::Export => self.export(cx),
            Action::Clear => self.clear(cx),
            Action::Reset => {
                if let Some(window)=&self.window{self.error=crate::dialogs::confirm(&self.engine,window,self.sender.clone(),crate::dialogs::Confirmation::Reset,
                    "Reset all settings?",
                    "Activity history is kept. Interface, activity and foreground preferences return to their defaults.",
                ).err();}
            }
            Action::Quit => {
                if self.safe_to_exit() {
                    match self.engine.operator_prepare_capture_restart() {
                        Ok(()) => cx.quit(),
                        Err(e) => self.error = Some(e.to_string()),
                    }
                } else {
                    self.error=Some("Computer use is still active or a capture confirmation is unresolved. Stop computer use and finish the macOS prompt before quitting.".into());
                }
            }
        }
        self.rebuild();
    }
}
