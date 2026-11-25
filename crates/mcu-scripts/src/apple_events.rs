//! Public Carbon Apple Event send hook. ABI declarations follow the macOS SDK's OSA.h,
//! AEDataModel.h and AppleEvents.h. Every outgoing event is checked at this boundary.
use crate::output::{self, Shared};
use serde_json::{Value, json};
use std::{
    collections::BTreeSet,
    ffi::c_void,
    sync::{Arc, atomic::Ordering},
    time::{Duration, Instant},
};

pub const fn cc(value: &[u8; 4]) -> u32 {
    u32::from_be_bytes(*value)
}
pub fn four(value: u32) -> String {
    String::from_utf8_lossy(&value.to_be_bytes()).into_owned()
}
#[repr(C, packed(2))]
pub struct Descriptor {
    pub kind: u32,
    pub _data: *mut c_void,
}
const _: () =
    assert!(std::mem::size_of::<Descriptor>() == 12 && std::mem::align_of::<Descriptor>() == 2);
impl Descriptor {
    pub fn empty() -> Self {
        Self {
            kind: 0,
            _data: std::ptr::null_mut(),
        }
    }
}
impl Drop for Descriptor {
    fn drop(&mut self) {
        unsafe { AEDisposeDesc(self) };
    }
}
pub type SendProc = unsafe extern "C" fn(
    *const Descriptor,
    *mut Descriptor,
    i32,
    i16,
    i32,
    *mut c_void,
    *mut c_void,
    *mut c_void,
) -> i16;
#[link(name = "Carbon", kind = "framework")]
unsafe extern "C" {
    pub fn OSASetSendProc(instance: *mut c_void, callback: SendProc, context: *mut c_void) -> i32;
    fn AECreateDesc(kind: u32, bytes: *const c_void, size: isize, result: *mut Descriptor) -> i16;
    fn AEDisposeDesc(desc: *mut Descriptor) -> i16;
    fn AEGetAttributeDesc(
        event: *const Descriptor,
        key: u32,
        kind: u32,
        result: *mut Descriptor,
    ) -> i16;
    fn AEGetParamDesc(
        event: *const Descriptor,
        key: u32,
        kind: u32,
        result: *mut Descriptor,
    ) -> i16;
    fn AEGetAttributePtr(
        event: *const Descriptor,
        key: u32,
        kind: u32,
        actual: *mut u32,
        bytes: *mut c_void,
        maximum: isize,
        size: *mut isize,
    ) -> i16;
    fn AEGetDescData(desc: *const Descriptor, bytes: *mut c_void, maximum: isize) -> i16;
    fn AEGetDescDataSize(desc: *const Descriptor) -> isize;
    fn AECoerceDesc(desc: *const Descriptor, kind: u32, result: *mut Descriptor) -> i16;
    fn AEDuplicateDesc(desc: *const Descriptor, result: *mut Descriptor) -> i16;
    fn AEPutAttributeDesc(event: *mut Descriptor, key: u32, value: *const Descriptor) -> i16;
    fn AESend(
        event: *const Descriptor,
        reply: *mut Descriptor,
        mode: i32,
        priority: i16,
        timeout: i32,
        idle: *mut c_void,
        filter: *mut c_void,
    ) -> i16;
    fn AEDeterminePermissionToAutomateTarget(
        target: *const Descriptor,
        class: u32,
        event: u32,
        ask: bool,
    ) -> i32;
}

pub struct Run {
    pub shared: Arc<Shared>,
    pub target_pid: i32,
    pub target_bundle: String,
    pub deadline: Instant,
    pub permitted: bool,
    pub automation: &'static str,
    pub prompted: bool,
    pub refusal: Option<Value>,
    pub address_types: BTreeSet<String>,
    pub activations: BTreeSet<String>,
    pub logs: Vec<String>,
    pub log_bytes: usize,
    pub logs_truncated: bool,
}
impl Run {
    pub fn new(shared: Arc<Shared>, request: &Value) -> Self {
        Self {
            shared,
            target_pid: request["targetPid"].as_i64().unwrap_or(0) as i32,
            target_bundle: request["targetBundleId"].as_str().unwrap_or("").into(),
            deadline: Instant::now()
                + Duration::from_millis(request["timeoutMs"].as_u64().unwrap_or(10000)),
            permitted: false,
            automation: "unknown",
            prompted: false,
            refusal: None,
            address_types: BTreeSet::new(),
            activations: BTreeSet::new(),
            logs: Vec::new(),
            log_bytes: 0,
            logs_truncated: false,
        }
    }
    pub fn permission(&mut self, ask: bool) -> i32 {
        if self.permitted {
            return 0;
        }
        let mut address = Descriptor::empty();
        if unsafe {
            AECreateDesc(
                cc(b"kpid"),
                (&raw const self.target_pid).cast(),
                std::mem::size_of::<i32>() as isize,
                &raw mut address,
            )
        } != 0
        {
            return -600;
        }
        let status = unsafe {
            AEDeterminePermissionToAutomateTarget(&address, cc(b"****"), cc(b"****"), ask)
        };
        self.permitted = status == 0;
        self.automation = match status {
            0 => "authorized",
            -1744 => "not_determined",
            -1743 => "denied",
            -600 => "target_not_running",
            _ => "unknown",
        };
        status
    }
    pub fn envelope(&self, mut body: Value) -> Value {
        body["automation"] =
            json!({"status":self.automation,"prompted":self.prompted,"target":self.shared.target});
        body["events"] = json!({"delivered":self.shared.delivered.load(Ordering::Acquire),"refused":self.shared.refused.load(Ordering::Acquire),"addressTypes":self.address_types,"activationsSkipped":self.activations});
        if !self.logs.is_empty() {
            body["logs"] = json!({"lines":self.logs,"truncated":self.logs_truncated});
        }
        body
    }
    fn refusal(&mut self, reason: &str, event: &str, message: &str) -> i16 {
        self.shared.refused.fetch_add(1, Ordering::AcqRel);
        if self.refusal.is_none() {
            self.refusal = Some(
                json!({"code":"script_event_refused","message":message,"details":{"reason":reason,"event":event}}),
            );
        }
        -1743
    }
    fn permission_refused(&mut self, event: &str, status: i32) -> i16 {
        self.shared.refused.fetch_add(1, Ordering::AcqRel);
        self.automation = match status {
            -1743 => "denied",
            -1744 => "not_determined",
            -600 => "target_not_running",
            _ => "unknown",
        };
        let prompt = format!(
            "“macOS Computer Use Scripts” wants access to control “{}”. Allowing control will provide access to documents and data in “{}”, and to perform actions within that app.",
            self.shared.target, self.shared.target
        );
        let data = match self.target_bundle.as_str() {
            "com.apple.iCal" => Some(("Calendars", true)),
            "com.apple.reminders" => Some(("Reminders", true)),
            "com.apple.AddressBook" => Some(("Contacts", false)),
            "com.apple.Photos" => Some(("Photos", false)),
            "com.apple.Music" => Some(("Media & Apple Music", false)),
            _ => None,
        };
        if self.permitted
            && [-1743, -1744].contains(&status)
            && let Some((permission, full)) = data
        {
            if self.refusal.is_none() {
                self.refusal = Some(
                    json!({"code":"privacy_permission_required","message":format!("macOS refused {}'s data to macOS Computer Use Scripts ({status}): Automation is allowed, but the app's data also requires the {permission} permission{} in System Settings > Privacy & Security. That command was not carried out.",self.shared.target,if full{" (Full Access)"}else{""}),"details":{"event":event,"status":status,"permission":permission,"prompt":prompt}}),
                );
            }
            return status as i16;
        }
        let code = if status == -1743 {
            "automation_denied"
        } else if status == -600 {
            "app_not_running"
        } else {
            "automation_permission_required"
        };
        if self.refusal.is_none() {
            self.refusal = Some(
                json!({"code":code,"message":format!("macOS Computer Use Scripts cannot control {} ({status}). No event was sent. The user can allow it in System Settings > Privacy & Security > Automation, or explicitly allowAutomationPrompt while at the Mac.",self.shared.target),"details":{"event":event,"status":status,"prompt":prompt}}),
            );
        }
        status as i16
    }
    fn addressee(&mut self, event: *const Descriptor) -> u8 {
        let mut address = Descriptor::empty();
        if unsafe { AEGetAttributeDesc(event, cc(b"addr"), cc(b"****"), &raw mut address) } != 0 {
            return 2;
        }
        self.address_types.insert(four(address.kind));
        if address.kind == cc(b"psn ") {
            let mut psn = [0_u32; 2];
            if unsafe { AEGetDescData(&address, psn.as_mut_ptr().cast(), 8) } == 0 && psn == [0, 2]
            {
                return 0;
            }
        }
        let mut process = Descriptor::empty();
        if unsafe { AECoerceDesc(&address, cc(b"kpid"), &raw mut process) } == 0 {
            let mut pid = 0_i32;
            if unsafe { AEGetDescData(&process, (&raw mut pid).cast(), 4) } == 0 {
                if pid == unsafe { libc::getpid() } {
                    return 0;
                }
                if pid == self.target_pid {
                    return 1;
                }
                return 2;
            }
        }
        if address.kind == cc(b"bund") {
            let bytes = descriptor_bytes(&address, 4096);
            if !self.target_bundle.is_empty()
                && String::from_utf8_lossy(&bytes)
                    .trim_end_matches('\0')
                    .eq_ignore_ascii_case(&self.target_bundle)
            {
                return 1;
            }
        }
        // Application URLs only pass when LaunchServices can coerce the exact running PID.
        // Bundle-name heuristics could accidentally grant a different application instance.
        2
    }
    unsafe fn send(
        &mut self,
        event: *const Descriptor,
        reply: *mut Descriptor,
        mode: i32,
        priority: i16,
        timeout: i32,
    ) -> i16 {
        let (class, id) = (
            attribute_code(event, cc(b"evcl")),
            attribute_code(event, cc(b"evid")),
        );
        let name = format!("{}/{}", four(class), four(id));
        // Safari and Chromium publish these JavaScript commands in their scripting dictionaries.
        if matches!(name.as_str(), "sfri/dojs" | "CrSu/ExJa") {
            return self.refusal(
                "script_execution",
                &name,
                "Browser JavaScript execution is unavailable.",
            );
        }
        let allowed = [
            "misc/curd",
            "syso/rand",
            "syso/GMT ",
            "ears/ffdr",
            "syso/offs",
            "syso/ntoc",
            "syso/cton",
            "syso/rond",
        ]
        .contains(&name.as_str());
        let addressee = self.addressee(event);
        if addressee == 2 {
            return self.refusal("other_app",&name,"The script addressed another application. This run is authorized for one target only.");
        }
        if addressee == 0 && name == "ascr/cmnt" {
            let mut descriptor = Descriptor::empty();
            if unsafe { AEGetParamDesc(event, cc(b"----"), cc(b"utf8"), &raw mut descriptor) } == 0
            {
                let bytes = descriptor_bytes(&descriptor, 4096);
                if self.logs.len() >= 100 || self.log_bytes + bytes.len() > 16384 {
                    self.logs_truncated = true;
                } else {
                    self.log_bytes += bytes.len();
                    self.logs.push(String::from_utf8_lossy(&bytes).into_owned());
                }
            }
            return 0;
        }
        let ticks = self
            .deadline
            .saturating_duration_since(Instant::now())
            .as_millis()
            .saturating_mul(60)
            / 1000;
        if ticks == 0 {
            return -1712;
        }
        let ticks = i32::try_from(ticks).unwrap_or(i32::MAX).max(1);
        let timeout = if timeout < 0 {
            ticks
        } else {
            timeout.min(ticks)
        };
        if addressee == 0 {
            if !allowed {
                return self.refusal("runner_command",&name,"The script attempted a runner command (shell, dialogs, clipboard, files, run script or AppleScriptObjC). Only the declared app's scripting commands are allowed.");
            }
            return unsafe {
                AESend(
                    event,
                    reply,
                    mode,
                    priority,
                    timeout,
                    std::ptr::null_mut(),
                    std::ptr::null_mut(),
                )
            };
        }
        if ["misc/actv", "aevt/rapp"].contains(&name.as_str()) {
            self.activations.insert(name);
            return 0;
        }
        if allowed {
            let mut copy = Descriptor::empty();
            let mut own = Descriptor::empty();
            let psn = [0_u32, 2_u32];
            if unsafe { AEDuplicateDesc(event, &raw mut copy) } != 0
                || unsafe { AECreateDesc(cc(b"psn "), psn.as_ptr().cast(), 8, &raw mut own) } != 0
                || unsafe { AEPutAttributeDesc(&raw mut copy, cc(b"addr"), &own) } != 0
            {
                return -10000;
            }
            return unsafe {
                AESend(
                    &copy,
                    reply,
                    mode,
                    priority,
                    timeout,
                    std::ptr::null_mut(),
                    std::ptr::null_mut(),
                )
            };
        }
        if [cc(b"syso"), cc(b"Jons"), cc(b"rdwr"), cc(b"ears")].contains(&class) {
            return self.refusal(
                "standard_additions",
                &name,
                "Standard Additions commands cannot be sent through the target app.",
            );
        }
        let status = self.permission(false);
        if status != 0 {
            return self.permission_refused(&name, status);
        }
        // A durable marker precedes delivery; parent cancellation can never claim no event ran
        // after it kills a helper that was inside AESend when its deadline expired.
        if self.shared.delivered.load(Ordering::Acquire) == 0
            && output::atomic(&self.shared.directory, "delivered", b"").is_err()
        {
            return self.refusal(
                "delivery_marker_failed",
                &name,
                "Cannot record script dispatch safely; no event sent.",
            );
        }
        self.shared.delivered.fetch_add(1, Ordering::AcqRel);
        let result = unsafe {
            AESend(
                event,
                reply,
                mode | 0x0002_0000,
                priority,
                timeout,
                std::ptr::null_mut(),
                std::ptr::null_mut(),
            )
        };
        if [-1743, -1744].contains(&result) {
            self.shared.delivered.fetch_sub(1, Ordering::AcqRel);
            return self.permission_refused(&name, i32::from(result));
        }
        result
    }
}
fn descriptor_bytes(descriptor: &Descriptor, maximum: usize) -> Vec<u8> {
    let size = unsafe { AEGetDescDataSize(descriptor) }.max(0) as usize;
    let mut bytes = vec![0; size.min(maximum)];
    if !bytes.is_empty() {
        unsafe { AEGetDescData(descriptor, bytes.as_mut_ptr().cast(), bytes.len() as isize) };
    }
    bytes
}
fn attribute_code(event: *const Descriptor, key: u32) -> u32 {
    let mut value = 0_u32;
    let mut kind = 0;
    let mut size = 0;
    unsafe {
        AEGetAttributePtr(
            event,
            key,
            cc(b"type"),
            &raw mut kind,
            (&raw mut value).cast(),
            4,
            &raw mut size,
        )
    };
    value
}
pub unsafe extern "C" fn send_hook(
    event: *const Descriptor,
    reply: *mut Descriptor,
    mode: i32,
    priority: i16,
    timeout: i32,
    _idle: *mut c_void,
    _filter: *mut c_void,
    context: *mut c_void,
) -> i16 {
    if event.is_null() || reply.is_null() || context.is_null() {
        return -1743;
    }
    // The hook runs synchronously on the OSA execution thread while Run remains live. Unwind
    // never crosses Carbon; a panic conservatively refuses the event.
    std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| unsafe {
        (&mut *context.cast::<Run>()).send(event, reply, mode, priority, timeout)
    }))
    .unwrap_or(-1743)
}
