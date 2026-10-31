use super::*;

impl ControlView {
    pub(super) fn general_settings(&mut self, cx: &mut Context<Self>) -> gpui::Div {
        let mut content = div().flex().flex_col().gap_4();
        content = content
            .child(div().text_xl().child("General"))
            .child(self.switch(
                "menuBarAlways",
                "Always show menu-bar icon",
                "Otherwise shown while agents are working or paused.",
                cx,
            ))
            .child(self.switch(
                "soundsEnabled",
                "Action sounds",
                "Off by default. Sounds are muted while paused and during VM tests.",
                cx,
            ))
            .child(div().text_sm().text_color(rgb(MUTED)).child(
                "Pause and Stop are always available from the Computer Use menu. Stop shortcut: ⌘.",
            ));
        let login = crate::login::label();
        let enabled = crate::login::status() == Ok(1);
        content = content.child(
            div()
                .flex()
                .items_center()
                .justify_between()
                .child(div().text_sm().child(format!("Open at login: {login}")))
                .child(button(
                    "login-item",
                    if enabled { "Turn off" } else { "Turn on" },
                    cx.listener(move |this, _, _, cx| {
                        this.error = crate::login::set(!enabled).err();
                        cx.notify();
                    }),
                )),
        );
        let mut sounds = div().flex().gap_2();
        for sound in ["Tink", "Pop", "Glass", "Purr", "Submarine", "Funk"] {
            sounds = sounds.child(button(
                sound,
                sound,
                cx.listener(move |this, _, _, cx| {
                    this.save_setting("soundName", serde_json::json!(sound), cx)
                }),
            ));
        }
        content = content.child(sounds);
        let mut events = div().flex().gap_2();
        for event in ["finished", "failed", "blocked"] {
            let selected = self.settings["soundEvents"]
                .as_array()
                .is_some_and(|rows| rows.iter().any(|v| v == event));
            events = events.child(button(
                event,
                format!("{} {event}", if selected { "✓" } else { "○" }),
                cx.listener(move |this, _, _, cx| {
                    let mut rows = this.settings["soundEvents"]
                        .as_array()
                        .cloned()
                        .unwrap_or_default();
                    rows.retain(|v| v != event);
                    if !selected {
                        rows.push(serde_json::json!(event));
                    }
                    this.save_setting("soundEvents", serde_json::json!(rows), cx);
                }),
            ));
        }
        content = content.child(events);
        let policy = self.engine.operator_overview().foreground_policy;
        let foreground_label = format!(
            "Bring apps forward: {}",
            policy
                .as_ref()
                .map(|p| format!("{:?}", p.mode))
                .unwrap_or_else(|| "Unavailable".into())
        );
        content = content.child(div().text_sm().child(foreground_label));
        let mut choices = div().flex().gap_2();
        for (id, label, mode) in [
            ("never", "Never", mcu_engine::ForegroundMode::Never),
            ("idle", "When idle", mcu_engine::ForegroundMode::WhenIdle),
            ("always", "Always", mcu_engine::ForegroundMode::Always),
        ] {
            choices = choices.child(button(
                id,
                label,
                cx.listener(move |this, _, _, cx| {
                    this.engine
                        .apply_operator_command(OperatorCommand::SetForegroundPolicy {
                            mode,
                            idle_seconds: 30,
                        });
                    this.operator = this.engine.operator_overview();
                    cx.notify();
                }),
            ));
        }
        content = content
            .child(choices)
            .child(div().text_xs().text_color(rgb(MUTED)).child(
                if policy.is_some_and(|p| p.persistent) {
                    "Foreground policy is persisted by the engine."
                } else {
                    "Foreground policy applies to this preview session."
                },
            ));

        content
    }
}
