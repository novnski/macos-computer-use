use crate::{cursors::Cursors, journal::Journal};
use futures::{FutureExt, StreamExt};
use gpui::{App, BorrowAppContext, Global};
use mcu_engine::LocalEngine;
use std::{
    collections::HashSet,
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
    time::{Duration, Instant},
};
pub struct SharedUi {
    pub journal: Arc<Journal>,
    pub revision: u64,
    pub settings: serde_json::Value,
}
impl Global for SharedUi {}
pub fn install(cx: &mut App, engine: LocalEngine) {
    let journal = Journal::new(engine.clone());
    cx.set_global(SharedUi{journal:journal.clone(),revision:0,settings:crate::preferences::read().unwrap_or_else(|_|serde_json::json!({"rustCursorEnabled":false,"enabled":false,"notices":false,"displayAwakeAllowed":false,"maxAgeDays":30,"maxEntries":5000}))});
    cx.set_global(crate::teach_panels::TeachPanels::default());
    let mut events = engine.subscribe_activity();
    cx.spawn(async move|cx|{
        let sender=match cx.update(|cx|cx.global::<crate::native_ui::NativeUi>().sender()){Ok(sender)=>sender,Err(_)=>return};
        let mut system=crate::system_ui::SystemUi::new(engine.clone(),sender.clone());let mut cursors=Cursors::default();let mut power=crate::power::Power::default();let mut presence=crate::presence::Presence::default();
        let mut attempted=HashSet::new();let mut active=false;let mut interval=Duration::from_secs(1);let mut presentation_ready=false;
        let mut last_preferences=Instant::now()-Duration::from_secs(1);let preferences_pending=Arc::new(AtomicBool::new(false));
        loop{
            let changed=if active{let event=events.next().fuse();let timer=cx.background_executor().timer(interval).fuse();futures::pin_mut!(event,timer);futures::select!{value=event=>{if value.is_none(){break;}true},_=timer=>false}}else{if events.next().await.is_none(){break;}true};
            let entries=engine.activity_snapshot();let tasks=engine.operator_activity_tasks();let operator=engine.operator_overview();
            let result=cx.update(|cx|{
                for request in engine.operator_pending_ui_requests(){let result=cx.update_global::<crate::native_ui::NativeUi,_>(|ui,cx|ui.test_control(&request,cx));engine.operator_answer_ui_request(&request.id,result);}
                if engine.operator_take_setup_request(){let _=sender.unbounded_send(crate::native_ui::Action::Page(crate::native_ui::Page::Status));}
                if last_preferences.elapsed()>=Duration::from_secs(1)&&preferences_pending.compare_exchange(false,true,Ordering::AcqRel,Ordering::Acquire).is_ok(){
                    last_preferences=Instant::now();let revision=cx.global::<crate::native_ui::NativeUi>().settings_revision();let pending=preferences_pending.clone();let sender=sender.clone();
                    cx.background_executor().spawn(async move{let result=crate::preferences::read();pending.store(false,Ordering::Release);let _=sender.unbounded_send(crate::native_ui::Action::SettingsLoaded(revision,result));}).detach();
                }
                let settings=cx.global::<SharedUi>().settings.clone();let allowed=settings["displayAwakeAllowed"]==true;engine.operator_set_display_awake_allowed(allowed);
                journal.configure(settings["enabled"].as_bool().unwrap_or(false),settings["maxAgeDays"].as_u64().unwrap_or(30),settings["maxEntries"].as_u64().unwrap_or(5000) as usize,settings["thumbnails"]==true);
                let visual=cursors.update(&entries,&settings,operator.paused,&tasks)|presence.update(&tasks,&entries,&settings,&operator)|cx.update_global::<crate::teach_panels::TeachPanels,_>(|panels,_|panels.update(&engine,&sender));
                let background=engine.operator_active_capture_work();let status=power.update(&tasks,allowed,operator.paused,background);let awake=status.active||status.display;engine.operator_update_keep_awake(status);
                if let Some(system)=&mut system{system.update(&entries,&settings,&operator,&tasks,background);}
                let menu_open=system.as_ref().is_some_and(|s|s.menu_open());active=visual||awake||background||menu_open;interval=if visual{Duration::from_millis(250)}else{Duration::from_secs(1)};
                if changed{
                    if engine.lifecycle_exit_ready(){cx.quit();return;}
                    journal.update(&entries);
                    if settings["thumbnails"]==true&&settings["enabled"]!=false{
                        for row in entries.iter().filter(|r|r.state=="finished"&&r.app_pid.is_some()&&r.window_bounds.is_some()){
                            if !attempted.insert(row.id.clone()){continue;}let row=row.clone();let engine=engine.clone();let journal=journal.clone();
                            cx.background_executor().spawn(async move{
                                let current=||engine.operator_activity_tasks().iter().any(|t|t.session==row.session&&t.started_ms<=row.started_ms&&t.app_pid==row.app_pid&&t.target_key==row.target_key);
                                if !current()||!journal.thumbnail_allowed(){return;}if let (Some(pid),Some(bounds))=(row.app_pid,row.window_bounds)&&let Ok(bytes)=engine.operator_activity_thumbnail(pid,bounds)&&current(){if journal.save_thumbnail(&row.id,&bytes).is_ok(){engine.refresh_presentation();}}
                            }).detach();
                        }
                    }
                    let keep=entries.iter().map(|r|r.id.as_str()).collect::<HashSet<_>>();attempted.retain(|id|keep.contains(id.as_str()));
                    cx.update_global::<crate::native_ui::NativeUi,_>(|ui,_|ui.refresh_presentation());cx.update_global::<SharedUi,_>(|s,_|s.revision=s.revision.wrapping_add(1));
                }
                let mut feedback=system.as_ref().map(|s|s.snapshot()).unwrap_or_else(||serde_json::json!({"statusItemVisible":false,"abortHotkey":{"registered":false},"menu":[]}));
                feedback["cursors"]=cursors.snapshot(&settings);feedback["settings"]=settings.clone();feedback["presence"]=presence.snapshot(settings["notices"]==true);feedback["setupWindowShown"]=serde_json::json!(cx.global::<crate::native_ui::NativeUi>().setup_visible());
                feedback["activity"]=serde_json::json!({"enabled":settings["enabled"],"count":journal.count(),"entries":journal.count(),"directory":crate::activity_settings::directory(),"testDirectory":cx.global::<crate::native_ui::NativeUi>().private_test_mode(),"storageError":journal.error(),"thumbnails":settings["thumbnails"],"maxEntries":settings["maxEntries"],"maxAgeDays":settings["maxAgeDays"]});
                feedback["reduceMotion"]=serde_json::json!({"enabled":crate::cursors::reduce_motion(),"source":"system"});engine.operator_update_feedback(feedback);
                if system.is_some()&&!presentation_ready{engine.mark_operator_presentation_ready();presentation_ready=true;}
            });if result.is_err(){break;}
        }
    }).detach();
}
