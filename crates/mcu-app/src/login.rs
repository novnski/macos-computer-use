//! Public macOS login-item API, only reached by an explicit Settings action.
use objc2::{
    msg_send,
    rc::Retained,
    runtime::{AnyClass, AnyObject},
};
use objc2_foundation::{NSBundle, NSString};
#[link(name = "ServiceManagement", kind = "framework")]
unsafe extern "C" {}
fn service() -> Result<Retained<AnyObject>, String> {
    let bundle = NSBundle::mainBundle();
    if !bundle.bundlePath().to_string().ends_with(".app")
        || bundle.executablePath().is_none_or(|path| {
            !["/mcu-app", "/macos-computer-use-worker"]
                .iter()
                .any(|name| path.to_string().ends_with(name))
        })
    {
        return Err("Available after installing a signed Rust app bundle".into());
    }
    let class = AnyClass::get(c"SMAppService").ok_or("Login-item service is unavailable")?;
    let service: Option<Retained<AnyObject>> = unsafe { msg_send![class, mainAppService] };
    service.ok_or("Login-item service is unavailable".into())
}
pub fn status() -> Result<i64, String> {
    let service = service()?;
    Ok(unsafe { msg_send![&*service, status] })
}
pub fn label() -> String {
    match status() {
        Ok(0) => "Off".into(),
        Ok(1) => "On".into(),
        Ok(2) => "Needs approval in System Settings".into(),
        Ok(_) => "Unavailable".into(),
        Err(error) => error,
    }
}
pub fn set(enabled: bool) -> Result<String, String> {
    let service = service()?;
    let mut error: *mut AnyObject = std::ptr::null_mut();
    let ok: bool = unsafe {
        if enabled {
            msg_send![&*service,registerAndReturnError:&mut error]
        } else {
            msg_send![&*service,unregisterAndReturnError:&mut error]
        }
    };
    if !ok {
        if !error.is_null() {
            let description: Retained<NSString> = unsafe { msg_send![error, localizedDescription] };
            return Err(description.to_string().chars().take(300).collect());
        }
        return Err("Login-item change was refused".into());
    }
    let actual = status()?;
    if enabled && actual != 1 {
        return Err(format!("Registration requires follow-up: {}", label()));
    }
    if !enabled && actual != 0 {
        return Err("Login item still appears registered; check System Settings".into());
    }
    Ok(label())
}
