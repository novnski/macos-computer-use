pub(super) fn structured_bundle_info(
    path: &std::path::Path,
) -> Result<serde_json::Value, EngineError> {
    let url = CFURL::from_path(path, true).ok_or(EngineError::ApplicationNotFound)?;
    let raw = unsafe { CFBundleCopyInfoDictionaryForURL(url.as_concrete_TypeRef()) };
    if raw.is_null() {
        return Err(EngineError::ApplicationNotFound);
    }
    let info: CFDictionary<CFString, CFType> = unsafe { CFDictionary::wrap_under_create_rule(raw) };
    let get = |key: &str| dictionary_string(&info, &CFString::new(key));
    Ok(
        serde_json::json!({"name":get("CFBundleDisplayName").or_else(||get("CFBundleName")).unwrap_or_else(||path.file_stem().unwrap_or_default().to_string_lossy().into_owned()),"bundleId":get("CFBundleIdentifier").unwrap_or_default(),"executable":get("CFBundleExecutable"),"path":path}),
    )
}
pub(super) fn structured_bundle_path(identity: &str) -> Result<std::path::PathBuf, EngineError> {
    if identity.starts_with('/') {
        let path = std::path::PathBuf::from(identity);
        if path.extension().is_some_and(|ext| ext == "app") && path.is_dir() {
            return Ok(path);
        }
        return Err(EngineError::ApplicationNotFound);
    }
    if let Some(url) = NSWorkspace::sharedWorkspace()
        .URLForApplicationWithBundleIdentifier(&NSString::from_str(identity))
    {
        if let Some(path) = url.path() {
            return Ok(std::path::PathBuf::from(path.to_string()));
        }
    }
    let mut paths = super::structured::installed_apps()
        .into_iter()
        .filter(|path| {
            structured_bundle_info(path).is_ok_and(|info| {
                [
                    info["name"].as_str(),
                    info["bundleId"].as_str(),
                    path.file_stem().and_then(|s| s.to_str()),
                ]
                .into_iter()
                .flatten()
                .any(|name| name == identity)
            })
        });
    let first = paths.next().ok_or(EngineError::ApplicationNotFound)?;
    if paths.next().is_some() {
        return Err(EngineError::ApplicationAmbiguous(2));
    }
    Ok(first)
}
pub(super) fn structured_target(
    identity: &str,
) -> Result<(RunningApplication, std::path::PathBuf, Vec<String>), EngineError> {
    let target = identity
        .parse::<i32>()
        .ok()
        .map(|pid| AppTarget::Pid { pid })
        .unwrap_or_else(|| AppTarget::Query {
            query: identity.into(),
        });
    let app = resolve_target(&target)?;
    let native = system_native_application(app.pid).ok_or(EngineError::ApplicationNotFound)?;
    let path = native
        .bundleURL()
        .and_then(|url| url.path())
        .map(|path| std::path::PathBuf::from(path.to_string()))
        .ok_or(EngineError::ApplicationNotFound)?;
    let info = structured_bundle_info(&path)?;
    let mut names = vec![
        app.name.clone(),
        path.to_string_lossy().into_owned(),
        format!("{}/", path.display()),
        path.file_name()
            .unwrap_or_default()
            .to_string_lossy()
            .into_owned(),
        path.file_stem()
            .unwrap_or_default()
            .to_string_lossy()
            .into_owned(),
    ];
    for key in ["name", "executable"] {
        if let Some(name) = info[key].as_str() {
            names.push(name.into());
        }
    }
    Ok((app, path, names))
}
pub(super) fn structured_authorize_installed(app: &RunningApplication) -> Result<(), EngineError> {
    ensure_target_allowed(app)
}
pub(super) fn structured_automation_prompt() -> bool {
    use core_foundation_sys::preferences::{
        CFPreferencesAppSynchronize, CFPreferencesCopyValue, kCFPreferencesAnyHost,
        kCFPreferencesCurrentUser,
    };
    let domain = CFString::new(&settings_domain());
    let value = unsafe {
        CFPreferencesAppSynchronize(domain.as_concrete_TypeRef());
        CFPreferencesCopyValue(
            CFString::new("AutomationPrompt").as_concrete_TypeRef(),
            domain.as_concrete_TypeRef(),
            kCFPreferencesCurrentUser,
            kCFPreferencesAnyHost,
        )
    };
    if value.is_null() {
        return false;
    }
    let value = unsafe { CFType::wrap_under_create_rule(value) };
    value
        .downcast::<CFString>()
        .is_some_and(|value| value.to_string() == "allow")
}
