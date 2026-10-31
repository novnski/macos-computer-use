use crate::{cursors::Cursors, journal::Journal};
use futures::{FutureExt, StreamExt};
use gpui::{App, AppContext, BorrowAppContext, Global};
use mcu_engine::LocalEngine;
use std::{collections::HashSet, sync::Arc, time::Duration};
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
    cx.set_global(crate::teach_panels::TeachPanels::default());
    let mut events = engine.subscribe_activity();
    cx.spawn(async move |cx| {
        let sender = match cx.update(|cx| cx.global::<crate::native_ui::NativeUi>().sender()) {
            Ok(sender) => sender,
            Err(_) => return,
        };
        let mut system = crate::system_ui::SystemUi::new(engine.clone(), sender.clone());
        let mut cursors = Cursors::default();
        let mut power = crate::power::Power::default();
        let mut presence = crate::presence::Presence::default();
        let mut attempted = HashSet::new();
        let mut active = false;
        let mut presentation_ready=false;
        loop {
            let changed = if active {
                let event = events.next().fuse();
                let timer = cx
                    .background_executor()
                    .timer(Duration::from_millis(250))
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
            let tasks = engine.operator_activity_tasks();
            let operator = engine.operator_overview();
            let result = cx.update(|cx| {
                for request in engine.operator_pending_ui_requests(){let result=cx.update_global::<crate::native_ui::NativeUi,_>(|ui,cx|ui.test_control(&request,cx));engine.operator_answer_ui_request(&request.id,result);}
                if engine.operator_take_setup_request(){let _=sender.unbounded_send(crate::native_ui::Action::Page(crate::native_ui::Page::Status));}
                let settings = cx.global::<SharedUi>().settings.clone();
                let allowed = settings["displayAwakeAllowed"] == true;
                engine.operator_set_display_awake_allowed(allowed);
                journal.configure(
                    settings["enabled"].as_bool().unwrap_or(true),
                    settings["maxAgeDays"].as_u64().unwrap_or(30),
                    settings["maxEntries"].as_u64().unwrap_or(5000) as usize,
                );
                active = cursors.update(&entries, &settings, operator.paused,&tasks);
                let status = power.update(&tasks, allowed, operator.paused);
                active |= status.active;
                engine.operator_update_keep_awake(status);
                active |= presence.update(&tasks, &entries, &settings, &operator);
                active |= cx.update_global::<crate::teach_panels::TeachPanels, _>(|panels, _| {
                    panels.update(&engine, &sender)
                });
                if let Some(system) = &mut system {
                    system.update(&entries, &settings, &operator, &tasks);
                    active|=system.menu_open();
                }
                if changed {
                    if engine.lifecycle_exit_ready(){cx.quit();return;}
                    journal.update(&entries);
                    if settings["thumbnails"] == true && settings["enabled"] != false {
                        for row in entries.iter().filter(|r| {
                            r.state == "finished"
                                && r.app_pid.is_some()
                                && r.window_bounds.is_some()
                        }) {
                            if !attempted.insert(row.id.clone()) {
                                continue;
                            }
                            let row = row.clone();
                            let engine = engine.clone();
                            let journal = journal.clone();
                            cx.background_executor()
                                .spawn(async move {
                                    if let (Some(pid), Some(bounds)) =
                                        (row.app_pid, row.window_bounds)
                                        && let Ok(bytes) =
                                            engine.operator_activity_thumbnail(pid, bounds)
                                    {
                                        let _ = journal.save_thumbnail(&row.id, &bytes);
                                    }
                                })
                                .detach();
                        }
                    }
                    let keep = entries
                        .iter()
                        .map(|r| r.id.as_str())
                        .collect::<HashSet<_>>();
                    attempted.retain(|id| keep.contains(id.as_str()));
                    cx.update_global::<crate::native_ui::NativeUi, _>(|ui, _| {
                        ui.refresh_presentation()
                    });
                    cx.update_global::<SharedUi, _>(|s, _| s.revision = s.revision.wrapping_add(1));
                }
                let mut feedback=system.as_ref().map(|s|s.snapshot()).unwrap_or_else(||serde_json::json!({"statusItemVisible":false,"abortHotkey":{"registered":false},"menu":[]}));
                feedback["cursors"]=cursors.snapshot(&settings);feedback["settings"]=settings.clone();feedback["presence"]=presence.snapshot(settings["notices"]==true);
                feedback["setupWindowShown"]=serde_json::json!(cx.global::<crate::native_ui::NativeUi>().setup_visible());
                feedback["activity"]=serde_json::json!({"enabled":settings["enabled"],"count":journal.rows().len(),"storageError":journal.error(),"thumbnails":settings["thumbnails"],"maxEntries":settings["maxEntries"],"maxAgeDays":settings["maxAgeDays"]});
                feedback["reduceMotion"]=serde_json::json!({"enabled":crate::cursors::reduce_motion(),"source":"system"});
                engine.operator_update_feedback(feedback);
                if system.is_some()&&!presentation_ready{engine.mark_operator_presentation_ready();presentation_ready=true;}
            });
            if result.is_err() {
                break;
            }
        }
    })
    .detach();
}
