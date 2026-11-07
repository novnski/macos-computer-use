//! The global Stop chord. A registered Carbon hot key is consumed by the system and needs neither
//! Input Monitoring nor Accessibility, so it still works when a grant is missing.
use mcu_engine::{LocalEngine, OperatorCommand};
use std::{ffi::c_void, ptr::null_mut, sync::OnceLock};

#[repr(C)]
struct HotKeyId {
    signature: u32,
    id: u32,
}
#[repr(C)]
struct EventTypeSpec {
    class: u32,
    kind: u32,
}
type Handler = extern "C" fn(*mut c_void, *mut c_void, *mut c_void) -> i32;
#[link(name = "Carbon", kind = "framework")]
unsafe extern "C" {
    fn GetApplicationEventTarget() -> *mut c_void;
    fn InstallEventHandler(
        target: *mut c_void,
        handler: Handler,
        count: usize,
        types: *const EventTypeSpec,
        user_data: *mut c_void,
        out: *mut *mut c_void,
    ) -> i32;
    fn RegisterEventHotKey(
        key_code: u32,
        modifiers: u32,
        id: HotKeyId,
        target: *mut c_void,
        options: u32,
        out: *mut *mut c_void,
    ) -> i32;
}
const fn four_cc(code: &[u8; 4]) -> u32 {
    u32::from_be_bytes(*code)
}
const PERIOD: u32 = 47;
const COMMAND: u32 = 1 << 8;
const OPTION: u32 = 1 << 11;
const CONTROL: u32 = 1 << 12;
const HOT_KEY_PRESSED: u32 = 5;
static ENGINE: OnceLock<LocalEngine> = OnceLock::new();
extern "C" fn pressed(_next: *mut c_void, _event: *mut c_void, _data: *mut c_void) -> i32 {
    // This app registers one hot key, so the event needs no further reading.
    if let Some(engine) = ENGINE.get() {
        engine.apply_operator_command(OperatorCommand::StopAll);
    }
    0
}
/// Returns the Carbon status: 0 when the chord is registered.
pub fn register(engine: LocalEngine) -> i32 {
    if ENGINE.set(engine).is_err() {
        return -1;
    }
    let types = EventTypeSpec {
        class: four_cc(b"keyb"),
        kind: HOT_KEY_PRESSED,
    };
    let id = HotKeyId {
        signature: four_cc(b"mcuS"),
        id: 1,
    };
    let (mut handler, mut hot_key) = (null_mut(), null_mut());
    unsafe {
        let target = GetApplicationEventTarget();
        let status = InstallEventHandler(target, pressed, 1, &types, null_mut(), &mut handler);
        if status != 0 {
            return status;
        }
        RegisterEventHotKey(
            PERIOD,
            COMMAND | OPTION | CONTROL,
            id,
            target,
            0,
            &mut hot_key,
        )
    }
}
