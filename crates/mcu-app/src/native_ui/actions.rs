use super::*;
impl NativeUi {
    pub fn perform(&mut self, action: Action, cx: &mut App) {
        match action {
            Action::Page(page) => {
                self.show(page, true, cx);
                return;
            }
            Action::PickPage => return,
            Action::PickSetting(_) => return,
            Action::SettingsLoaded(revision, result) => {
                if revision != self.settings_revision {
                    return;
                }
                match result {
                    Ok(value) => {
                        if self.settings == value {
                            return;
                        }
                        self.settings_revision = self.settings_revision.wrapping_add(1);
                        self.settings = value;
                        self.publish(cx);
                    }
                    Err(error) => {
                        if self.error.as_ref() == Some(&error) {
                            return;
                        }
                        self.error = Some(error);
                    }
                }
                if !self.visible() {
                    return;
                }
            }
            Action::SessionFilter(session) => self.activity_session = session,
            Action::AppFilter(app) => self.activity_app = app,
            Action::Occlusion => {
                self.rebuild();
                self.engine.refresh_presentation();
                return;
            }
            Action::Closed(generation) => {
                if generation != self.window_generation {
                    return;
                }
                if let Some(window) = &self.window
                    && let Some(sheet) = window.attachedSheet()
                {
                    window.endSheet_returnCode(&sheet, 0);
                }
                self.status_revision = self.status_revision.wrapping_add(1);
                self.checking = false;
                self.window = None;
                self.delegate = None;
                self.targets.clear();
                self.table = None;
                self.table_view = None;
                self.engine.refresh_presentation();
                return;
            }
            Action::Refresh => {
                if self.checking || !self.visible() {
                    return;
                }
                self.checking = true;
                self.status_revision = self.status_revision.wrapping_add(1);
                let status_revision = self.status_revision;
                self.settings_revision = self.settings_revision.wrapping_add(1);
                match crate::preferences::read() {
                    Ok(value) => {
                        self.settings = value;
                        self.publish(cx);
                    }
                    Err(e) => self.error = Some(e),
                }
                let journal = self.journal.clone();
                let engine = self.engine.clone();
                cx.background_executor()
                    .spawn(async move {
                        let _ = journal.reload();
                        engine.refresh_presentation();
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
                                let _ = sender.unbounded_send(Action::Status(
                                    status_revision,
                                    Box::new(status),
                                    permissions,
                                ));
                            })
                            .detach();
                    }
                    Err(e) => {
                        self.checking = false;
                        self.error = Some(e);
                    }
                }
            }
            Action::Status(status_revision, result, permissions) => {
                if status_revision != self.status_revision {
                    return;
                }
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
                        self.status_error = None;
                    }
                    Err(e) => self.status_error = Some(e),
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
                self.engine.apply_operator_command(OperatorCommand::Pause);
                self.record_operator_action("pause");
            }
            Action::Resume => {
                self.engine.apply_operator_command(OperatorCommand::Resume);
                self.record_operator_action("resume");
            }
            Action::Stop => {
                self.engine.apply_operator_command(OperatorCommand::StopAll);
                self.record_operator_action("stop");
            }
            Action::StopTarget(key, name) => self
                .engine
                .apply_operator_command(OperatorCommand::StopTarget { key, name }),
            Action::Privacy(anchor) => cx.open_url(&format!(
                "x-apple.systempreferences:com.apple.preference.security?{anchor}"
            )),
            action @ (Action::ScreenRequest | Action::ScreenVerify) => {
                self.checking = true;
                self.status_revision = self.status_revision.wrapping_add(1);
                let status_revision = self.status_revision;
                self.error = None;
                self.status_error=Some(if matches!(action,Action::ScreenVerify){"Verifying capture. Answer any macOS confirmation, then check the recorded result."}else{"Requesting Screen Recording. The grant is checked again after the system request."}.into());
                let engine = self.engine.clone();
                let sender = self.sender.clone();
                cx.background_executor()
                    .spawn(async move {
                        let result = if matches!(action, Action::ScreenVerify) {
                            engine.operator_verify_screen_access()
                        } else {
                            engine.operator_request_screen_access()
                        };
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
                        let _ = sender.unbounded_send(Action::Status(
                            status_revision,
                            Box::new(status),
                            permissions,
                        ));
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
                if let Some(window) = &self.window {
                    self.error = crate::dialogs::text(
                        &self.engine,
                        window,
                        self.sender.clone(),
                        crate::dialogs::Edit::Sites,
                        "Blocked websites",
                        "One pattern per line: example.com, *.example.com, example.com/path.",
                        &text,
                    )
                    .err();
                }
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
            Action::ChooseApp(capture) => {
                if let Some(window) = &self.window {
                    self.error =
                        crate::dialogs::app(&self.engine, window, self.sender.clone(), capture)
                            .err();
                }
            }
            Action::AppChosen(key, name, capture, _permit) => {
                if capture {
                    self.error = self
                        .engine
                        .operator_set_capture_excluded(&key, true)
                        .err()
                        .map(|e| e.to_string());
                } else {
                    let mut rows = self.settings["blockedApps"]
                        .as_array()
                        .cloned()
                        .unwrap_or_default();
                    rows.retain(|r| r["key"] != key);
                    rows.push(json!({"key":key,"name":name}));
                    self.save("blockedApps", json!(rows), cx);
                }
            }
            Action::TextEdited(kind, text, _permit) => match kind {
                crate::dialogs::Edit::Sites => self.save(
                    "blockedSites",
                    json!(
                        text.split([',', '\n'])
                            .map(str::trim)
                            .filter(|s| !s.is_empty())
                            .collect::<Vec<_>>()
                    ),
                    cx,
                ),
                crate::dialogs::Edit::Retention => match text.trim().parse::<u64>() {
                    Ok(days) => self.save("maxAgeDays", json!(days), cx),
                    Err(_) => self.error = Some("Enter a whole number from 1 to 365".into()),
                },
            },
            Action::Confirmed(crate::dialogs::Confirmation::Reset, _permit) => {
                self.settings_revision = self.settings_revision.wrapping_add(1);
                self.error = crate::preferences::reset().err();
                self.settings = crate::preferences::read().unwrap_or_default();
                self.engine
                    .apply_operator_command(OperatorCommand::SetForegroundPolicy {
                        mode: mcu_engine::ForegroundMode::WhenIdle,
                        idle_seconds: 30,
                    });
                self.publish(cx);
            }
            Action::Confirmed(crate::dialogs::Confirmation::Clear, permit) => {
                self.clear_confirmed(permit, cx)
            }
            Action::ExportTo(path, permit) => self.export_to(path, permit, cx),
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
                if let Some(window) = &self.window {
                    self.error = crate::dialogs::text(
                        &self.engine,
                        window,
                        self.sender.clone(),
                        crate::dialogs::Edit::Retention,
                        "Activity retention",
                        "Keep activity for 1 to 365 days.",
                        &self.settings["maxAgeDays"].to_string(),
                    )
                    .err();
                }
            }
            Action::Filter => self.failed_only = !self.failed_only,
            Action::Export => self.export(cx),
            Action::Clear => self.clear(cx),
            Action::Reset => {
                if let Some(window) = &self.window {
                    self.error=crate::dialogs::confirm(&self.engine,window,self.sender.clone(),crate::dialogs::Confirmation::Reset,
                    "Reset all settings?",
                    "Activity history is kept. Interface, activity and foreground preferences return to their defaults.",
                ).err();
                }
            }
            Action::Quit => {
                let reason = self.exit_block_reason();
                let result = if let Some(reason) = reason {
                    Err(reason)
                } else {
                    self.engine
                        .operator_prepare_capture_restart()
                        .map_err(|e| e.to_string())
                };
                match result {
                    Ok(()) => cx.quit(),
                    Err(error) => {
                        if self.window.is_none() {
                            self.show(Page::Status, true, cx);
                        }
                        self.error = Some(error);
                    }
                }
            }
        }
        self.rebuild();
    }
}
