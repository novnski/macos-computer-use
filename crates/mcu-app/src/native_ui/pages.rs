use super::*;
impl NativeUi {
    pub(super) fn fill(&mut self, f: &mut Form) {
        match self.page {
            Page::Status => self.setup(f),
            Page::General => self.general(f),
            Page::Appearance => self.appearance(f),
            Page::Blocked => self.blocked(f),
            Page::Activity => self.activity(f),
            Page::Advanced => self.advanced(f),
            Page::CapturePrivacy => self.capture_privacy(f),
        }
    }
    pub(super) fn setting(&self, f: &mut Form, key: &str, title: &str) {
        f.toggle(key, title, self.settings[key].as_bool().unwrap_or(false));
    }
    fn setup(&self, f: &mut Form) {
        let operator = self.engine.operator_overview();
        f.title("Permissions and control");
        f.label(
            "operator.state",
            if operator.paused {
                "Paused"
            } else if operator.stopped_all {
                "Stopped by you"
            } else {
                "Computer use enabled"
            },
            18.,
            false,
        );
        f.button(
            "operator.pause",
            if operator.paused {
                "Resume computer use"
            } else {
                "Pause computer use"
            },
            if operator.paused {
                Action::Resume
            } else {
                Action::Pause
            },
        );
        f.button("operator.stop", "Stop all computer use", Action::Stop);
        f.section("1  Accessibility");
        f.label(
            "setup.accessibility",
            if self.permissions.accessibility {
                "Allowed"
            } else {
                "Needs access"
            },
            15.,
            false,
        );
        f.note("Enable Computer Use in Privacy & Security → Accessibility.");
        f.button(
            "setup.accessibility.open",
            "Open Accessibility Settings",
            Action::Privacy("Privacy_Accessibility"),
        );
        f.section("2  Screen Recording");
        f.label(
            "setup.screenRecording",
            if self.permissions.screen_recording {
                "System grant is on"
            } else if self.stored_screen_grant == Some(true) {
                "Grant is saved · restart required to apply it"
            } else if self.stored_screen_grant == Some(false) {
                "Needs access"
            } else {
                "Grant off in this process · saved grant could not be checked"
            },
            15.,
            false,
        );
        f.button(
            "setup.screenRecording.open",
            "Open Screen Recording Settings",
            Action::Privacy("Privacy_ScreenCapture"),
        );
        f.button(
            "setup.screenRecording.request",
            "Request Screen Recording…",
            Action::ScreenRequest,
        );
        f.button(
            "setup.screenRecording.verify",
            "Verify Screen Recording…",
            Action::ScreenVerify,
        );
        let consent = self.permissions.screen_capture;
        let prompt = match consent.prompt {
            mcu_engine::CapturePromptState::Visible => {
                "A macOS capture confirmation is showing. Choose in that prompt."
            }
            mcu_engine::CapturePromptState::Absent => {
                "No capture confirmation was observed. Your choice remains unverified."
            }
            mcu_engine::CapturePromptState::Indeterminate => {
                "Capture confirmation could not be checked. No grant is inferred."
            }
        };
        f.label("setup.captureConfirmation", prompt, 12., true);
        if consent.unresolved || consent.recovered_pending {
            f.note("Capture confirmation is unresolved. Keep this app running until it settles.");
        }
        f.button(
            "setup.restart",
            "Restart to apply Screen Recording…",
            Action::Restart,
        );
        f.section("3  Browser connections");
        if self.browsers.is_empty() {
            f.note("No available browser connection. Load the extension, then refresh.");
        }
        for browser in &self.browsers {
            f.note(&format!(
                "{} · {}",
                browser.name,
                if browser.protocol < 4 {
                    "Extension reload needed"
                } else if !browser.policy_ready {
                    "Reconnect extension to this app"
                } else {
                    "Connected"
                }
            ));
            if let Some(app) = self
                .snapshot
                .applications
                .running
                .iter()
                .find(|app| u32::try_from(app.pid) == Ok(browser.pid))
            {
                let key = app_key(app);
                if !key.is_empty() {
                    f.button(
                        &format!("setup.browser.stop.{}", browser.pid),
                        &format!("Stop using {}", browser.name),
                        Action::StopTarget(key, browser.name.clone()),
                    );
                }
            }
        }
        f.button(
            "setup.refresh",
            if self.checking {
                "Checking…"
            } else {
                "Refresh status"
            },
            Action::Refresh,
        );
        f.note(
            "Returning from System Settings checks actual access. Opening it never grants access.",
        );
        f.section("Active tasks");
        for task in self.engine.operator_activity_tasks() {
            if let Some(key) = task.target_key {
                let name = task.app_name.unwrap_or_else(|| "App".into());
                f.button(
                    &format!("stop.{key}"),
                    &format!("Stop using {name}"),
                    Action::StopTarget(key, name),
                );
            }
        }
    }
    fn general(&self, f: &mut Form) {
        f.title("General");
        f.button(
            "settings.login",
            &format!("Open at login: {}", crate::login::label()),
            Action::Login(crate::login::status() != Ok(1)),
        );
        self.setting(f, "menuBarAlways", "Always show menu-bar icon");
        f.note("Stop: ⌃⌥⌘. globally, or ⌘. while this app is active.");
        f.toggle_choice(
            "notices",
            "Notifications",
            self.settings["notices"] == true,
            "noticePosition",
            &[
                ("top-center", "Top centre"),
                ("top-right", "Top right"),
                ("bottom-center", "Bottom centre"),
                ("bottom-right", "Bottom right"),
            ],
            self.settings["noticePosition"]
                .as_str()
                .unwrap_or("top-center"),
        );
        f.toggle_choice(
            "soundsEnabled",
            "Sounds",
            self.settings["soundsEnabled"] == true,
            "soundName",
            &[
                ("Tink", "Tink"),
                ("Pop", "Pop"),
                ("Glass", "Glass"),
                ("Purr", "Purr"),
                ("Submarine", "Submarine"),
                ("Funk", "Funk"),
            ],
            self.settings["soundName"].as_str().unwrap_or("Tink"),
        );
        let mut events = Vec::new();
        for event in ["started", "finished", "failed", "blocked", "stopped"] {
            let mut rows = self.settings["soundEvents"]
                .as_array()
                .cloned()
                .unwrap_or_default();
            let on = rows.iter().any(|v| v == event);
            rows.retain(|v| v != event);
            if !on {
                rows.push(json!(event));
            }
            events.push((
                event,
                event,
                Action::Setting("soundEvents".into(), json!(rows)),
                on,
            ));
        }
        f.checkbox_row(&events);
        f.section("Bringing apps to the front");
        if let Some(policy) = self.engine.operator_overview().foreground_policy {
            let mode = match policy.mode {
                mcu_engine::ForegroundMode::Never => "never",
                mcu_engine::ForegroundMode::WhenIdle => "when_idle",
                mcu_engine::ForegroundMode::Always => "always",
            };
            f.popup(
                "foreground.policy",
                "Bring apps forward",
                &[
                    ("never", "Never"),
                    ("when_idle", "When idle"),
                    ("always", "Always"),
                ],
                mode,
                "_foreground",
            );
            if !policy.persistent {
                f.note("This policy is active for this process; it could not be saved.");
            }
        } else {
            f.note("Foreground policy is unavailable.");
        }
        f.section("Permissions");
        f.note(&format!(
            "Accessibility: {} · Screen Recording: {}",
            if self.permissions.accessibility {
                "Allowed"
            } else {
                "Needs access"
            },
            if self.permissions.screen_recording {
                "Grant on"
            } else {
                "Needs access"
            }
        ));
        f.page(Page::Status, "Open Setup…");
    }
    fn appearance(&self, f: &mut Form) {
        f.title("Appearance");
        f.label("appearance.preview", "➤  Agent · App", 32., false);
        f.note("The dart and label stay legible without live blur. Motion respects Reduce Motion.");
        self.setting(f, "rustCursorEnabled", "Show agent cursors");
        let scale = self.settings["cursorScale"].as_f64().unwrap_or(1.);
        f.label(
            "cursor.scale",
            &format!("Cursor size: {scale:.2}×"),
            15.,
            false,
        );
        for (name, delta) in [("Smaller", -0.25), ("Larger", 0.25)] {
            f.button(
                &format!("cursor.{name}"),
                name,
                Action::Setting(
                    "cursorScale".into(),
                    json!((scale + delta).clamp(0.75, 1.75)),
                ),
            );
        }
        for (key, items) in [
            (
                "cursorColor",
                vec![
                    ("wallpaper", "Wallpaper"),
                    ("accent", "System accent"),
                    ("palette", "Session colours"),
                ],
            ),
            (
                "cursorLabel",
                vec![
                    ("client", "Client"),
                    ("client_app", "Client and app"),
                    ("none", "No label"),
                ],
            ),
        ] {
            for (value, title) in items {
                f.button(
                    &format!("{key}.{value}"),
                    &format!(
                        "{} {title}",
                        if self.settings[key] == value {
                            "✓"
                        } else {
                            "○"
                        }
                    ),
                    Action::Setting(key.into(), json!(value)),
                );
            }
        }
        self.setting(f, "cursorThinking", "Thinking animation");
        self.setting(f, "clickRipples", "Click ripples");
        self.setting(
            f,
            "windowShadow",
            "Soft shadow behind the controlled window",
        );
    }
    fn blocked(&self, f: &mut Form) {
        f.title("Blocked apps and sites");
        self.setting(f, "blockPasswordManagers", "Password managers and Keychain");
        self.setting(f, "blockFinance", "Finance apps");
        self.setting(f, "blockDeveloperTools", "Terminals and editors");
        f.button("blocked.sites", "Edit blocked websites…", Action::Sites);
        if let Some(sites) = self.settings["blockedSites"].as_array() {
            for site in sites {
                f.note(site.as_str().unwrap_or(""));
            }
        }
        let blocked = self.settings["blockedApps"]
            .as_array()
            .cloned()
            .unwrap_or_default();
        f.section("Apps");
        f.button("blocked.choose", "Choose an app…", Action::ChooseApp(false));
        for row in &blocked {
            let key = row["key"].as_str().unwrap_or("");
            let name = row["name"].as_str().unwrap_or(key);
            f.control(
                &format!("blocked.{key}"),
                name,
                Action::BlockApp(key.into(), name.into(), false),
                Some(true),
            );
        }
        for app in self
            .snapshot
            .applications
            .running
            .iter()
            .filter(|a| a.pid != std::process::id() as i32)
            .take(40)
        {
            let key = app_key(app);
            if key.is_empty() || blocked.iter().any(|r| r["key"] == key) {
                continue;
            }
            f.control(
                &format!("block.{key}"),
                &format!("Block {}", app.name),
                Action::BlockApp(key, app.name.clone(), true),
                Some(false),
            );
        }
        f.note("Blocking refuses access immediately without approval prompts.");
    }
    fn advanced(&self, f: &mut Form) {
        f.title("Advanced");
        f.note(&format!("Computer Use {}", env!("CARGO_PKG_VERSION")));
        f.note("Doctor: mcu doctor");
        f.note(&format!(
            "Activity folder: {}",
            crate::activity_settings::directory().display()
        ));
        f.note("Your MCP host owns tool approval. Only you can change these settings.");
        f.page(Page::CapturePrivacy, "Capture Privacy…");
        f.button("settings.reload", "Reload saved settings", Action::Refresh);
        f.button("settings.reset", "Reset All Settings…", Action::Reset);
    }
    fn capture_privacy(&self, f: &mut Form) {
        f.title("Capture Privacy");
        f.note("Secure fields are filled before screenshots, OCR, recordings and thumbnails.");
        f.note("Password managers and Keychain Access are never captured by default.");
        f.note("Per-app choices affect pixels independently of blocked-app and host approvals.");
        f.button(
            "capturePrivacy.choose",
            "Add an app to Never Capture…",
            Action::ChooseApp(true),
        );
        match self.engine.operator_capture_privacy() {
            Ok(choices) => {
                let apps = self
                    .snapshot
                    .applications
                    .running
                    .iter()
                    .filter(|a| a.pid != std::process::id() as i32)
                    .take(40)
                    .collect::<Vec<_>>();
                let ids = apps
                    .iter()
                    .map(|a| app_key(a))
                    .filter(|k| !k.is_empty())
                    .collect::<Vec<_>>();
                let classified = match self.engine.operator_classify_apps(&ids) {
                    Ok(rows) => rows,
                    Err(e) => {
                        f.note(&format!("Capture privacy readback unavailable: {e}"));
                        return;
                    }
                };
                for app in apps {
                    let key = app_key(app);
                    if key.is_empty() {
                        continue;
                    }
                    let excluded = choices
                        .iter()
                        .find(|c| c.key == key)
                        .map(|c| c.never_capture)
                        .unwrap_or_else(|| {
                            classified
                                .iter()
                                .find(|r| r["query"] == key || r["key"] == key)
                                .is_some_and(|r| r["neverCapture"] == true)
                        });
                    f.control(
                        &format!("capturePrivacy.{key}"),
                        &format!("Never capture {}", app.name),
                        Action::NeverCapture(key, !excluded),
                        Some(excluded),
                    );
                }
            }
            Err(e) => f.note(&format!("Capture privacy unavailable: {e}")),
        }
    }
}
fn app_key(app: &mcu_engine::RunningApplication) -> String {
    app.bundle_id
        .clone()
        .or_else(|| {
            objc2_app_kit::NSRunningApplication::runningApplicationWithProcessIdentifier(app.pid)
                .and_then(|a| a.executableURL())
                .and_then(|u| u.path())
                .map(|p| format!("path:{}", p))
        })
        .unwrap_or_default()
}
