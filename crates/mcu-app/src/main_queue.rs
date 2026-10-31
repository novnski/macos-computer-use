//! Real GPUI main-executor heartbeats and fixed, verified diagnostic jobs. Parked while idle.
use futures::StreamExt;
use gpui::App;
use mcu_engine::LocalEngine;
pub fn install(cx: &mut App, engine: LocalEngine) -> Result<(), mcu_engine::EngineError> {
    let mut wake = engine.subscribe_main_queue_jobs();
    // This function is called by Application::run on the actual AppKit main thread.
    engine.main_queue_ready()?;
    cx.spawn(async move |cx| {
        while wake.next().await.is_some() {
            let engine = engine.clone();
            if cx
                .update(move |_| {
                    for job in engine.drain_main_queue_jobs() {
                        if let Err(error) = job.run_on_main() {
                            eprintln!("Main queue job failed: {}", error.code());
                        }
                    }
                })
                .is_err()
            {
                break;
            }
        }
    })
    .detach();
    Ok(())
}
