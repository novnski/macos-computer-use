use super::*;

impl ControlView {
    pub(super) fn activity_settings(&mut self, cx: &mut Context<Self>) -> gpui::Div {
        let mut content = div().flex().flex_col().gap_4();
        let journal = cx.global::<crate::presentation::SharedUi>().journal.clone();
        let rows = journal.rows();
        content = content
            .child(div().text_xl().child("Activity Timeline"))
            .child(self.switch(
                "rustHistoryEnabled",
                "Record activity metadata",
                "No typed text, page URLs, window titles or screenshot pixels.",
                cx,
            ));
        let days = self.settings["rustHistoryDays"].as_u64().unwrap_or(30);
        content = content.child(
            div()
                .flex()
                .gap_3()
                .items_center()
                .child(div().text_sm().child(format!(
                    "Retention: {days} days · {} retained actions",
                    rows.len()
                )))
                .child(button(
                    "retention",
                    "Change retention…",
                    cx.listener(move |this, _, _, cx| {
                        if let Some(value) = crate::dialogs::text(
                            "Activity retention",
                            "Keep metadata for 1 to 365 days.",
                            &days.to_string(),
                        ) {
                            match value.parse::<u64>() {
                                Ok(days) => this.save_setting(
                                    "rustHistoryDays",
                                    serde_json::json!(days),
                                    cx,
                                ),
                                Err(_) => {
                                    this.error = Some("Enter a whole number from 1 to 365".into());
                                    cx.notify();
                                }
                            }
                        }
                    }),
                )),
        );
        content = content.child(
            div()
                .flex()
                .gap_2()
                .child(button(
                    "filter",
                    if self.failed_only {
                        "Show all"
                    } else {
                        "Show failures"
                    },
                    cx.listener(|this, _, _, cx| {
                        this.failed_only = !this.failed_only;
                        this.activity_offset = 0;
                        cx.notify();
                    }),
                ))
                .child(button(
                    "export",
                    "Export…",
                    cx.listener(|this, _, _, cx| this.export_history(cx)),
                ))
                .child(button(
                    "clear",
                    "Clear History…",
                    cx.listener(|this, _, _, cx| this.clear_history(cx)),
                )),
        );
        if let Some(error) = journal.error() {
            content = content.child(
                div()
                    .text_sm()
                    .text_color(rgb(AMBER))
                    .child(format!("History storage: {error}")),
            );
        }
        let selected = rows
            .iter()
            .rev()
            .filter(|row| {
                !self.failed_only
                    || row.state == "failed"
                    || row.state == "refused"
                    || row.delivery == "unknown"
            })
            .skip(self.activity_offset)
            .take(100)
            .collect::<Vec<_>>();
        if selected.is_empty() {
            content = content.child(
                div()
                    .text_sm()
                    .text_color(rgb(MUTED))
                    .child("No matching activity."),
            );
        }
        for row in selected {
            content = content.child(
                div()
                    .flex()
                    .flex_col()
                    .gap_1()
                    .p_3()
                    .bg(rgb(PANEL))
                    .rounded_md()
                    .child(div().text_sm().child(format!(
                        "{} · {} · {}",
                        row.operation,
                        row.app_name.as_deref().unwrap_or("System"),
                        row.state
                    )))
                    .child(div().text_xs().text_color(rgb(MUTED)).child(format!(
                        "{} ms · {} · session {}",
                        row.duration_ms,
                        row.delivery,
                        row.session.chars().take(16).collect::<String>()
                    ))),
            );
        }
        content = content.child(
            div()
                .flex()
                .gap_2()
                .child(button(
                    "newer",
                    "Newer",
                    cx.listener(|this, _, _, cx| {
                        this.activity_offset = this.activity_offset.saturating_sub(100);
                        cx.notify();
                    }),
                ))
                .child(button(
                    "older",
                    "Older",
                    cx.listener(|this, _, _, cx| {
                        this.activity_offset = (this.activity_offset + 100).min(2000);
                        cx.notify();
                    }),
                )),
        );

        content
    }
    fn export_history(&mut self, cx: &mut Context<Self>) {
        let journal = cx.global::<crate::presentation::SharedUi>().journal.clone();
        let job = cx
            .background_executor()
            .spawn(async move { journal.export() });
        cx.spawn(async move |this, cx| {
            let result = job.await;
            let _ = this.update(cx, |this, cx| {
                this.error = Some(match result {
                    Ok(path) => format!("Export saved to {}", path.display()),
                    Err(error) => error,
                });
                cx.notify();
            });
        })
        .detach();
    }
    fn clear_history(&mut self, cx: &mut Context<Self>) {
        if !crate::dialogs::confirm(
            "Clear activity history?",
            "This deletes retained activity metadata. Your settings are kept.",
        ) {
            return;
        }
        self.engine.clear_activity();
        let journal = cx.global::<crate::presentation::SharedUi>().journal.clone();
        let job = cx
            .background_executor()
            .spawn(async move { journal.clear() });
        cx.spawn(async move |this, cx| {
            job.await;
            let _ = this.update(cx, |this, cx| {
                this.activity_offset = 0;
                cx.notify();
            });
        })
        .detach();
    }
}
