//! Graceful SIGTERM for the engine host (docs/features/rust-recording.md, item 7).
//!
//! SIGTERM asks for an orderly shutdown, for example at logout. A dispatch signal source runs the
//! work on an ordinary queue, never inside a signal handler: active recordings are stopped through
//! their normal path (bounded), then the host is asked to quit through its own shutdown. A second
//! SIGTERM, or a host that has not exited soon after, gets the default action. SIGKILL and crashes
//! are unaffected and keep the private-partial recovery contract.
use crate::{EngineError, LocalEngine};
use std::{
    ffi::c_void,
    sync::{
        OnceLock,
        atomic::{AtomicBool, Ordering},
    },
    time::Duration,
};

/// Time requested recordings get to finalize before the host quits anyway.
const RECORDING_DEADLINE: Duration = Duration::from_secs(2);
/// A host that has not exited this long after being asked gets the default SIGTERM action.
const QUIT_BACKSTOP: Duration = Duration::from_secs(5);

static SIGNALLED: AtomicBool = AtomicBool::new(false);
static QUIT: AtomicBool = AtomicBool::new(false);
static SOURCE: OnceLock<usize> = OnceLock::new();

#[repr(C)]
struct DispatchSourceType {
    _private: [u8; 0],
}
unsafe extern "C" {
    static _dispatch_source_type_signal: DispatchSourceType;
    fn dispatch_source_create(
        kind: *const DispatchSourceType,
        handle: usize,
        mask: usize,
        queue: *mut c_void,
    ) -> *mut c_void;
    fn dispatch_source_set_event_handler(source: *mut c_void, handler: *const c_void);
    fn dispatch_resume(object: *mut c_void);
    fn dispatch_get_global_queue(identifier: isize, flags: usize) -> *mut c_void;
}

/// True once SIGTERM asked for an orderly shutdown and recordings had their bounded time. The
/// host then quits through its normal path.
pub fn termination_requested() -> bool {
    QUIT.load(Ordering::Acquire)
}

impl LocalEngine {
    /// Stop and finalize every active recording, waiting at most `timeout`.
    pub fn finish_recordings_for_shutdown(&self, timeout: Duration) -> bool {
        self.recordings.finish_all("engine_shutdown", timeout)
    }
}

fn default_action() {
    // SAFETY: restoring the default disposition and raising from an ordinary thread.
    unsafe {
        libc::signal(libc::SIGTERM, libc::SIG_DFL);
        libc::raise(libc::SIGTERM);
    }
}

/// Install once per host process. Later calls are no-ops.
pub fn install_graceful_termination(engine: LocalEngine) -> Result<(), EngineError> {
    if SOURCE.get().is_some() {
        return Ok(());
    }
    let handler = block2::RcBlock::new(move || {
        if SIGNALLED.swap(true, Ordering::AcqRel) {
            default_action();
            return;
        }
        let engine = engine.clone();
        let spawned = std::thread::Builder::new()
            .name("mcu-termination".into())
            .spawn(move || {
                let _ = engine.finish_recordings_for_shutdown(RECORDING_DEADLINE);
                QUIT.store(true, Ordering::Release);
                std::thread::sleep(QUIT_BACKSTOP);
                default_action();
            });
        if spawned.is_err() {
            default_action();
        }
    });
    // SAFETY: the signal source type and global queue are process-lifetime libdispatch objects;
    // the event handler block is copied by libdispatch. SIGTERM's default action is ignored only
    // after the source exists, so a failed setup leaves the default behaviour in place.
    unsafe {
        let queue = dispatch_get_global_queue(0, 0);
        let source = dispatch_source_create(
            &raw const _dispatch_source_type_signal,
            libc::SIGTERM as usize,
            0,
            queue,
        );
        if source.is_null() {
            return Err(EngineError::Capture(
                "graceful termination source unavailable".into(),
            ));
        }
        dispatch_source_set_event_handler(
            source,
            (&*handler as *const block2::Block<dyn Fn()>).cast(),
        );
        libc::signal(libc::SIGTERM, libc::SIG_IGN);
        dispatch_resume(source);
        let _ = SOURCE.set(source as usize);
    }
    Ok(())
}
