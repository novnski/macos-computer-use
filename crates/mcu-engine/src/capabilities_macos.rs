use objc2::runtime::AnyClass;
use objc2_foundation::NSProcessInfo;
use serde_json::{Map, Value, json};
use std::{
    ffi::{CStr, CString},
    sync::OnceLock,
};

struct Entry {
    id: &'static str,
    kind: &'static str,
    source: &'static str,
    usage: &'static str,
    resolution: &'static str,
    since: Option<&'static str>,
    available: bool,
    detail: Option<String>,
}
impl Entry {
    fn private_symbol(id: &'static str, source: &'static str, usage: &'static str) -> Self {
        Self {
            id,
            kind: "private",
            source,
            usage,
            resolution: "dlsym",
            since: None,
            available: symbol(id),
            detail: None,
        }
    }
    fn private_classes(names: &[&'static str], source: &'static str, usage: &'static str) -> Self {
        let missing = names
            .iter()
            .filter(|name| !class(name))
            .copied()
            .collect::<Vec<_>>();
        Self {
            id: names[0],
            kind: "private",
            source,
            usage,
            resolution: "objc_class",
            since: None,
            available: missing.is_empty(),
            detail: (!missing.is_empty()).then(|| format!("missing {}", missing.join(", "))),
        }
    }
    fn public(
        id: &'static str,
        since: &'static str,
        source: &'static str,
        usage: &'static str,
        resolution: &'static str,
        available: bool,
    ) -> Self {
        Self {
            id,
            kind: "public",
            source,
            usage,
            resolution,
            since: Some(since),
            available,
            detail: None,
        }
    }
    fn json(&self) -> Value {
        let mut row = json!({"available":self.available,"kind":self.kind,"source":self.source,"use":self.usage,"resolution":self.resolution});
        if let Some(since) = self.since {
            row["since"] = json!(since);
        }
        if let Some(detail) = &self.detail {
            row["detail"] = json!(detail);
        }
        row
    }
}
fn symbol(name: &str) -> bool {
    let Ok(name) = CString::new(name) else {
        return false;
    };
    // SAFETY: this presence-only query uses an existing-image handle and a terminated name.
    // The returned address is never dereferenced, cast to a function, or called.
    !unsafe { libc::dlsym(libc::RTLD_DEFAULT, name.as_ptr()) }.is_null()
}
fn class(name: &str) -> bool {
    CString::new(name)
        .ok()
        .is_some_and(|name| AnyClass::get(&name).is_some())
}
fn sysctl_string(name: &CStr) -> Option<String> {
    let mut size = 0;
    // SAFETY: both sysctl calls are read-only; the second buffer has the queried bounded size.
    if unsafe {
        libc::sysctlbyname(
            name.as_ptr(),
            std::ptr::null_mut(),
            &raw mut size,
            std::ptr::null_mut(),
            0,
        )
    } != 0
        || size == 0
        || size > 4096
    {
        return None;
    }
    let mut bytes = vec![0_u8; size];
    if unsafe {
        libc::sysctlbyname(
            name.as_ptr(),
            bytes.as_mut_ptr().cast(),
            &raw mut size,
            std::ptr::null_mut(),
            0,
        )
    } != 0
        || size > bytes.len()
    {
        return None;
    }
    CStr::from_bytes_until_nul(&bytes[..size])
        .ok()?
        .to_str()
        .ok()
        .map(str::to_owned)
}
fn translated() -> bool {
    let mut value = 0_i32;
    let mut size = std::mem::size_of_val(&value);
    // SAFETY: a fixed read-only sysctl and correctly sized integer storage. This key is absent
    // on native ARM processes, which are therefore not translated.
    unsafe {
        libc::sysctlbyname(
            c"sysctl.proc_translated".as_ptr(),
            (&raw mut value).cast(),
            &raw mut size,
            std::ptr::null_mut(),
            0,
        ) == 0
            && size == std::mem::size_of_val(&value)
            && value == 1
    }
}
pub(super) fn report() -> &'static Value {
    static REPORT: OnceLock<Value> = OnceLock::new();
    REPORT.get_or_init(|| {
        let version=NSProcessInfo::processInfo().operatingSystemVersion();
        let at_least=|major:isize,minor:isize|(version.majorVersion,version.minorVersion)>=(major,minor);
        let version_string=if version.patchVersion==0{format!("{}.{}",version.majorVersion,version.minorVersion)}else{format!("{}.{}.{}",version.majorVersion,version.minorVersion,version.patchVersion)};
        let pasteboard=AnyClass::get(c"NSPasteboard").is_some_and(|class|class.instance_method(objc2::sel!(accessBehavior)).is_some());
        // RecognizeDocumentsRequest is a public Swift-only value type, not an ObjC class.
        // This exported nominal type descriptor is listed in the macOS 27 Vision SDK's TBD.
        // dlsym omits Mach-O's leading underscore. Presence does not invoke the Swift API and
        // does not describe Rust's separate VNRecognizeTextRequest/geometric-layout engine.
        let documents=at_least(26,0)&&symbol("$s6Vision25RecognizeDocumentsRequestVMn");
        let mut document=Entry::public("RecognizeDocumentsRequest","26.0","Vision","document structure OCR","dlsym",documents);
        document.detail=Some(if documents{"Public Swift type metadata is present; the Rust document-layout engine is a separate implementation."}else{"Public Swift type metadata is absent from loaded images; no document API was invoked."}.into());
        let entries=[
            Entry::private_symbol("CGEventSetWindowLocation","CoreGraphics","window-local event routing for background input"),
            Entry::private_symbol("SLEventPostToPid","SkyLight","per-process event posting"),
            Entry::private_classes(&["CGVirtualDisplay","CGVirtualDisplayDescriptor","CGVirtualDisplaySettings","CGVirtualDisplayMode"],"CoreGraphics","virtual displays"),
            Entry::private_symbol("SLSCopyManagedDisplaySpaces","SkyLight","Spaces inventory"),
            Entry::private_symbol("_AXUIElementGetWindow","HIServices","Accessibility element to CGWindowID"),
            Entry::private_symbol("responsibility_get_pid_responsible_for_pid","libsystem","TCC responsible-process diagnostics"),
            Entry::public("SCRecordingOutput","15.0","ScreenCaptureKit","session video recording","objc_class",at_least(15,0)&&class("SCRecordingOutput")),
            document,
            Entry::public("AudioHardwareCreateProcessTap","14.2","CoreAudio","per-process audio taps","dlsym",at_least(14,2)&&symbol("AudioHardwareCreateProcessTap")),
            Entry::public("NSPasteboard.accessBehavior","15.4","AppKit","Paste from Other Apps status","objc_selector",at_least(15,4)&&pasteboard),
        ];
        let mut rows=Map::new();let mut available=Vec::new();let mut unavailable=Vec::new();
        for entry in entries {
            if rows.contains_key(entry.id) { continue; }
            if entry.available { available.push(entry.id); } else { unavailable.push(entry.id); }
            rows.insert(entry.id.into(), entry.json());
        }
        let arch=match std::env::consts::ARCH{"aarch64"=>"arm64",other=>other};
        json!({"schema":1,"os":{"name":"macOS","version":version_string,"build":sysctl_string(c"kern.osversion")},"arch":arch,"translated":translated(),"entries":rows,"available":available,"unavailable":unavailable})
    })
}
