use crate::{cursors::Cursors, journal::Journal};
use futures::{FutureExt, StreamExt};
use gpui::{App, BorrowAppContext, Global};
use mcu_engine::LocalEngine;
use std::sync::Arc;

pub struct SharedUi {
    pub journal: Arc<Journal>,
    pub revision: u64,
    pub settings: serde_json::Value,
}
impl Global for SharedUi {}
pub fn install(cx: &mut App, engine: LocalEngine) {
    let journal = Journal::new();
    cx.set_global(SharedUi {
        journal: journal.clone(),
        revision: 0,
        settings: crate::preferences::read().unwrap_or_else(
            |_| serde_json::json!({"rustCursorEnabled":false,"rustHistoryEnabled":false}),
        ),
    });
    let mut events = engine.subscribe_activity();
    cx.spawn(async move |cx| {
        let mut system = crate::system_ui::SystemUi::new(engine.clone());
        let mut cursors = Cursors::default();
        let mut active = false;
        loop {
            let changed = if active {
                let event = events.next().fuse();
                let timer = cx
                    .background_executor()
                    .timer(std::time::Duration::from_millis(250))
                    .fuse();
                futures::pin_mut!(event, timer);
                futures::select! {value=event=>{if value.is_none(){break;}true},_=timer=>false}
            } else {
                if events.next().await.is_none() {
                    break;
                }
                true
            };
            let entries = engine.activity_snapshot();
            let result = cx.update(|cx| {
                let settings = cx.global::<SharedUi>().settings.clone();
                journal.configure(
                    settings["rustHistoryEnabled"].as_bool().unwrap_or(true),
                    settings["rustHistoryDays"].as_u64().unwrap_or(30),
                );
                active = cursors.update(&entries, &settings, engine.operator_overview().paused);
                if let Some(system) = &mut system {
                    system.update(&entries, &settings, engine.operator_overview().paused);
                }
                if changed {
                    journal.update(&entries);
                }
                cx.update_global::<SharedUi, _>(|state, _| {
                    state.revision = state.revision.wrapping_add(1)
                });
            });
            if result.is_err() {
                break;
            }
        }
    })
    .detach();
}
