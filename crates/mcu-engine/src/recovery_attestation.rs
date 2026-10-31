//! Bind recovery code to the loaded app's authenticated resource seal at startup.
use crate::EngineError;
use std::path::{Path, PathBuf};

pub(crate) struct RecoveryHelperIdentity {
    pub path: PathBuf,
    pub sha256: String,
    pub bytes: u64,
    pub signer_team: String,
}
fn failure() -> EngineError {
    crate::perception::error(
        "session_recovery_untrusted",
        "The loaded app has no verified signed recovery helper identity",
    )
}

#[cfg(target_os = "macos")]
mod signing {
    use super::*;
    use core_foundation::{
        base::{CFType, TCFType},
        data::CFData,
        dictionary::CFDictionary,
        string::CFString,
        url::CFURL,
    };
    use core_foundation_sys::{
        base::CFTypeRef, data::CFDataRef, dictionary::CFDictionaryRef, string::CFStringRef,
        url::CFURLRef,
    };
    #[link(name = "Security", kind = "framework")]
    unsafe extern "C" {
        fn SecCodeCopySelf(flags: u32, code: *mut CFTypeRef) -> i32;
        fn SecCodeCheckValidity(code: CFTypeRef, flags: u32, requirement: CFTypeRef) -> i32;
        fn SecCodeValidateFileResource(
            code: CFTypeRef,
            path: CFStringRef,
            data: CFDataRef,
            flags: u32,
        ) -> i32;
        fn SecCodeCopySigningInformation(
            code: CFTypeRef,
            flags: u32,
            information: *mut CFDictionaryRef,
        ) -> i32;
        fn SecStaticCodeCreateWithPath(path: CFURLRef, flags: u32, code: *mut CFTypeRef) -> i32;
        fn SecStaticCodeCheckValidity(code: CFTypeRef, flags: u32, requirement: CFTypeRef) -> i32;
        fn SecRequirementCreateWithString(
            text: CFStringRef,
            flags: u32,
            requirement: *mut CFTypeRef,
        ) -> i32;
        static kSecCodeInfoTeamIdentifier: CFStringRef;
        static kSecCodeInfoIdentifier: CFStringRef;
    }
    fn requirement(team: &str, id: &str) -> Result<CFType, EngineError> {
        let text = CFString::new(&format!(
            "anchor apple generic and certificate leaf[subject.OU] = \"{team}\" and identifier \"{id}\""
        ));
        let mut raw = std::ptr::null();
        // SAFETY: fixed requirement syntax, a validated 10-character signer team and
        // internal fixed identifier, with a live CFString and exact Create-rule out pointer.
        if unsafe { SecRequirementCreateWithString(text.as_concrete_TypeRef(), 0, &mut raw) } != 0
            || raw.is_null()
        {
            return Err(failure());
        }
        // SAFETY: successful Create API returned an owned requirement CF object.
        Ok(unsafe { CFType::wrap_under_create_rule(raw) })
    }
    fn information(code: &CFType) -> Result<(String, String), EngineError> {
        let mut raw = std::ptr::null();
        // SAFETY: live Code CF object and exact writable out pointer; flag2 is the
        // public kSecCSSigningInformation. Successful Create-rule data is retained.
        if unsafe { SecCodeCopySigningInformation(code.as_CFTypeRef(), 2, &mut raw) } != 0
            || raw.is_null()
        {
            return Err(failure());
        }
        // SAFETY: successful Copy API returned an owned CFDictionary.
        let info: CFDictionary<CFString, CFType> =
            unsafe { CFDictionary::wrap_under_create_rule(raw) };
        // SAFETY: these are immutable framework-exported CFString constants.
        let (team_key, id_key) = unsafe {
            (
                CFString::wrap_under_get_rule(kSecCodeInfoTeamIdentifier),
                CFString::wrap_under_get_rule(kSecCodeInfoIdentifier),
            )
        };
        let team = info
            .find(team_key)
            .and_then(|value| value.downcast::<CFString>())
            .map(|value| value.to_string())
            .ok_or_else(failure)?;
        let id = info
            .find(id_key)
            .and_then(|value| value.downcast::<CFString>())
            .map(|value| value.to_string())
            .ok_or_else(failure)?;
        if team.len() != 10
            || !team
                .bytes()
                .all(|byte| byte.is_ascii_uppercase() || byte.is_ascii_digit())
            || id.is_empty()
            || id.len() > 160
        {
            return Err(failure());
        }
        Ok((team, id))
    }
    pub(super) fn manifest_team(bytes: &[u8]) -> Result<String, EngineError> {
        let mut raw = std::ptr::null();
        // SAFETY: CopySelf obtains the actual running Code object, not a replacement path.
        if unsafe { SecCodeCopySelf(0, &mut raw) } != 0 || raw.is_null() {
            return Err(failure());
        }
        // SAFETY: successful CopySelf returned an owned CFType-compatible code object.
        let code = unsafe { CFType::wrap_under_create_rule(raw) };
        // SAFETY: live dynamic code, default public validation flags and no requirement.
        if unsafe { SecCodeCheckValidity(code.as_CFTypeRef(), 0, std::ptr::null()) } != 0 {
            return Err(failure());
        }
        let (team, id) = information(&code)?;
        if id != "dev.novnski.macos-computer-use.worker" {
            return Err(failure());
        }
        let expected = requirement(&team, "dev.novnski.macos-computer-use.worker")?;
        // A TeamIdentifier string alone is not a certificate identity: enforce its
        // Apple signing anchor and certificate OU against the actual loaded code.
        if unsafe { SecCodeCheckValidity(code.as_CFTypeRef(), 0, expected.as_CFTypeRef()) } != 0 {
            return Err(failure());
        }
        let path = CFString::new("Resources/rust-build-manifest.json");
        let data = CFData::from_buffer(bytes);
        // SAFETY: all CF references stay alive. This public API authenticates the exact
        // supplied bytes against the loaded code's resource seal, rather than trusting a
        // mutable manifest pathname. Resource paths are relative to bundle Contents.
        if unsafe {
            SecCodeValidateFileResource(
                code.as_CFTypeRef(),
                path.as_concrete_TypeRef(),
                data.as_concrete_TypeRef(),
                0,
            )
        } != 0
        {
            return Err(failure());
        }
        // Recheck dynamic validity after resource validation as well; no disk-only
        // signer lookup can substitute for the running image's code identity.
        if unsafe { SecCodeCheckValidity(code.as_CFTypeRef(), 0, expected.as_CFTypeRef()) } != 0 {
            return Err(failure());
        }
        Ok(team)
    }
    pub(super) fn snapshot_signature(path: &Path, team: &str) -> Result<(), EngineError> {
        let url = CFURL::from_path(path, false).ok_or_else(failure)?;
        let mut raw = std::ptr::null();
        // SAFETY: live file URL and exact writable Copy-rule out pointer.
        if unsafe { SecStaticCodeCreateWithPath(url.as_concrete_TypeRef(), 0, &mut raw) } != 0
            || raw.is_null()
        {
            return Err(failure());
        }
        // SAFETY: successful Create API returned an owned Code CF object.
        let code = unsafe { CFType::wrap_under_create_rule(raw) };
        // SAFETY: public kSecCSStrictValidate(1<<4)|kSecCSCheckAllArchitectures(1).
        let expected = requirement(team, "dev.novnski.macos-computer-use.mcu-browser-host")?;
        if unsafe { SecStaticCodeCheckValidity(code.as_CFTypeRef(), 17, expected.as_CFTypeRef()) }
            != 0
        {
            return Err(failure());
        }
        let (actual_team, id) = information(&code)?;
        if actual_team != team || id != "dev.novnski.macos-computer-use.mcu-browser-host" {
            return Err(failure());
        }
        Ok(())
    }
}

#[cfg(target_os = "macos")]
pub(crate) fn capture(main: &Path) -> Result<RecoveryHelperIdentity, EngineError> {
    use std::io::Read;
    use std::os::unix::fs::{MetadataExt, OpenOptionsExt};
    let macos = main.parent().ok_or_else(failure)?;
    let contents = macos.parent().ok_or_else(failure)?;
    let bundle = contents.parent().ok_or_else(failure)?;
    if macos.file_name().is_none_or(|name| name != "MacOS")
        || contents.file_name().is_none_or(|name| name != "Contents")
        || bundle.extension().is_none_or(|name| name != "app")
    {
        return Err(failure());
    }
    let path = contents.join("Resources/rust-build-manifest.json");
    let file = std::fs::OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(path)
        .map_err(|_| failure())?;
    let metadata = file.metadata().map_err(|_| failure())?;
    if !metadata.is_file()
        || metadata.nlink() != 1
        || metadata.len() > 1024 * 1024
        || metadata.mode() & 0o022 != 0
    {
        return Err(failure());
    }
    let mut bytes = Vec::with_capacity(metadata.len() as usize);
    file.take(1024 * 1024 + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| failure())?;
    if bytes.len() > 1024 * 1024 {
        return Err(failure());
    }
    let team = signing::manifest_team(&bytes)?;
    let manifest: serde_json::Value = serde_json::from_slice(&bytes).map_err(|_| failure())?;
    let products = manifest
        .get("products")
        .and_then(|value| value.as_array())
        .filter(|value| value.len() <= 64)
        .ok_or_else(failure)?;
    let mut matches = products
        .iter()
        .filter(|value| value["path"].as_str() == Some("Contents/MacOS/mcu-browser-host"));
    let product = matches.next().ok_or_else(failure)?;
    if matches.next().is_some() {
        return Err(failure());
    }
    let sha256 = product["sha256"]
        .as_str()
        .filter(|value| {
            value.len() == 64
                && value
                    .bytes()
                    .all(|byte| byte.is_ascii_hexdigit() && !byte.is_ascii_uppercase())
        })
        .ok_or_else(failure)?;
    let length = product["bytes"]
        .as_u64()
        .filter(|value| *value > 0 && *value <= 512 * 1024 * 1024)
        .ok_or_else(failure)?;
    Ok(RecoveryHelperIdentity {
        path: macos.join("mcu-browser-host"),
        sha256: sha256.to_owned(),
        bytes: length,
        signer_team: team,
    })
}
#[cfg(not(target_os = "macos"))]
pub(crate) fn capture(_: &Path) -> Result<RecoveryHelperIdentity, EngineError> {
    Err(failure())
}
pub(crate) fn verify_signature(path: &Path, team: &str) -> Result<(), EngineError> {
    #[cfg(target_os = "macos")]
    {
        signing::snapshot_signature(path, team)
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (path, team);
        Err(failure())
    }
}
