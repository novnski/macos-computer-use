fn lifecycle_url_path(url: &objc2::runtime::AnyObject) -> Option<String> {
    let path: Option<objc2::rc::Retained<NSString>> = unsafe { objc2::msg_send![url, path] };
    path.map(|path| path.to_string())
}

fn lifecycle_installed_path(query: &str) -> Result<String, EngineError> {
    if query.is_empty() || query.len() > 4_096 {
        return Err(EngineError::InvalidInput(
            "app must be a name, bundle ID or .app path".into(),
        ));
    }
    let expanded = if let Some(path) = query.strip_prefix("~/") {
        std::path::PathBuf::from(std::env::var_os("HOME").unwrap_or_default()).join(path)
    } else {
        std::path::PathBuf::from(query)
    };
    if expanded.is_absolute() {
        return expanded
            .canonicalize()
            .ok()
            .filter(|path| path.extension().is_some_and(|extension| extension == "app"))
            .map(|path| path.to_string_lossy().into_owned())
            .ok_or(EngineError::ApplicationNotFound);
    }
    let workspace = NSWorkspace::sharedWorkspace();
    // A running bundle ID names that exact copy; LaunchServices' default may be another copy of
    // the same ID. Several running copies stay ambiguous and prepare_start refuses them.
    let running = NSRunningApplication::runningApplicationsWithBundleIdentifier(&NSString::from_str(query))
        .iter()
        .collect::<Vec<_>>();
    if let [native] = running.as_slice()
        && let Some(path) = native.bundleURL().and_then(|url| url.path())
    {
        return std::fs::canonicalize(path.to_string())
            .map(|path| path.to_string_lossy().into_owned())
            .map_err(|_| EngineError::ApplicationNotFound);
    }
    let bundle: Option<objc2::rc::Retained<objc2::runtime::AnyObject>> = unsafe {
        objc2::msg_send![&*workspace,URLForApplicationWithBundleIdentifier:&*NSString::from_str(query)]
    };
    if let Some(path) = bundle.as_deref().and_then(lifecycle_url_path) {
        return std::fs::canonicalize(path)
            .map(|path| path.to_string_lossy().into_owned())
            .map_err(|_| EngineError::ApplicationNotFound);
    }
    let mut bases = vec![
        "/Applications".into(),
        "/Applications/Utilities".into(),
        "/System/Applications".into(),
        "/System/Applications/Utilities".into(),
        "/System/Volumes/Preboot/Cryptexes/App/System/Applications".into(),
    ];
    bases.push(
        std::path::PathBuf::from(std::env::var_os("HOME").unwrap_or_default())
            .join("Applications")
            .to_string_lossy()
            .into_owned(),
    );
    let mut matches = HashSet::new();
    for base in bases {
        let Ok(entries) = std::fs::read_dir(base) else {
            continue;
        };
        for entry in entries.take(4_096).flatten() {
            let path = entry.path();
            if path.extension().is_none_or(|extension| extension != "app") {
                continue;
            }
            let Ok(path) = path.canonicalize() else {
                continue;
            };
            let Some(url) = CFURL::from_path(&path, true) else {
                continue;
            };
            let raw = unsafe { CFBundleCopyInfoDictionaryForURL(url.as_concrete_TypeRef()) };
            if raw.is_null() {
                continue;
            }
            let info: CFDictionary<CFString, CFType> =
                unsafe { CFDictionary::wrap_under_create_rule(raw) };
            let names = [
                path.file_stem()
                    .map(|name| name.to_string_lossy().into_owned()),
                dictionary_string(&info, &CFString::new("CFBundleDisplayName")),
                dictionary_string(&info, &CFString::new("CFBundleName")),
                dictionary_string(&info, &CFString::new("CFBundleIdentifier")),
            ];
            if names
                .into_iter()
                .flatten()
                .any(|name| name.to_lowercase() == query.to_lowercase())
            {
                matches.insert(path.to_string_lossy().into_owned());
            }
        }
    }
    match matches.len() {
        0 => Err(EngineError::ApplicationNotFound),
        1 => Ok(matches
            .into_iter()
            .next()
            .ok_or(EngineError::ApplicationNotFound)?),
        count => Err(EngineError::ApplicationAmbiguous(count)),
    }
}

fn lifecycle_documents(
    raw: Option<&[String]>,
    launch: &LaunchIdentity,
) -> Result<Vec<String>, EngineError> {
    let Some(raw) = raw else {
        return Ok(Vec::new());
    };
    if !(1..=20).contains(&raw.len()) {
        return Err(EngineError::InvalidInput(
            "open must contain 1..20 paths or URLs".into(),
        ));
    }
    // Refusals name the entry, as native/Worker.swift documentURLs (docs/features/tool-loop.md 11f).
    raw.iter().enumerate().map(|(index, item)| {
        if item.is_empty() || item.len()>4_096 || item.contains('\0') {return Err(EngineError::InvalidInput(format!("open[{index}] is not a usable path or URL")));}
        // A one-letter scheme is not a URL scheme (Swift requires more than one character).
        let mut path=None;
        if let Ok(url) = url::Url::parse(item) && url.scheme().len()>1 {
            let scheme=url.scheme();
            match scheme {
                "x-apple.systempreferences"=>{
                    let owner="com.apple.systempreferences";
                    if launch.bundle_id!=owner {return Err(EngineError::InvalidInput(format!("open[{index}] is a {scheme}: link, which opens in {owner}; start that app with it")));}
                    return Ok(item.clone());
                }
                "http"|"https"=>{
                    let refused=||EngineError::InvalidInput(format!("open[{index}] is a web page and {} does not open web pages; start a browser with it",launch.bundle_id));
                    if url.host_str().is_none() {return Err(EngineError::InvalidInput(format!("open[{index}] is a web URL without a host")));}
                    let native_url: Option<objc2::rc::Retained<objc2::runtime::AnyObject>> = unsafe {objc2::msg_send![objc2::class!(NSURL),URLWithString:&*NSString::from_str(item)]};
                    let native_url=native_url.ok_or_else(refused)?;
                    let applications:Option<objc2::rc::Retained<objc2_foundation::NSArray<objc2::runtime::AnyObject>>> = unsafe {objc2::msg_send![&*NSWorkspace::sharedWorkspace(),URLsForApplicationsToOpenURL:&*native_url]};
                    let supported=applications.is_some_and(|applications|applications.iter().filter_map(|app|lifecycle_url_path(&app)).any(|path|std::fs::canonicalize(path).ok().is_some_and(|path|path==Path::new(&launch.path))));
                    if !supported {return Err(refused());}
                    return Ok(item.clone());
                }
                "file"=>path=Some(url.to_file_path().map_err(|_|EngineError::InvalidInput(format!("open[{index}] is not a local file URL")))?),
                _=>return Err(EngineError::InvalidInput(format!("open[{index}] is a {scheme}: URL; open takes files (absolute or ~ paths, or file:// URLs), web pages for a browser, and System Settings' x-apple.systempreferences: links"))),
            }
        }
        let path=path.unwrap_or_else(||if let Some(item)=item.strip_prefix("~/") {std::path::PathBuf::from(std::env::var_os("HOME").unwrap_or_default()).join(item)} else {std::path::PathBuf::from(item)});
        if !path.is_absolute() {return Err(EngineError::InvalidInput(format!("open[{index}] is a relative path ({item}); open takes absolute or ~ paths, or file:// URLs")));}
        if !path.exists() {
            return Err(EngineError::Remote{code:"file_not_found".into(),message:format!("open[{index}]: no file at {}. Nothing was opened.",path.display()),outcome:mcu_protocol::Outcome::Refused});
        }
        Ok(path.to_string_lossy().into_owned())
    }).collect()
}

// A launch-relative wait needs only authoritative owner and window numbers. Do not discard
// an ID just because that window's geometry or AX surface is unavailable at this instant.
fn launch_wait_window_ids(pid: i32) -> Option<Vec<u32>> {
    let windows = create_window_list(kCGWindowListExcludeDesktopElements, kCGNullWindowID)
        .and_then(create_description_from_array)?;
    if windows.len() > 4096 {
        return None;
    }
    let owner = unsafe { CFString::wrap_under_get_rule(kCGWindowOwnerPID) };
    let number = unsafe { CFString::wrap_under_get_rule(kCGWindowNumber) };
    let mut ids = Vec::new();
    for row in windows.iter() {
        if dictionary_number(&row, &owner)? == i64::from(pid) {
            let id = u32::try_from(dictionary_number(&row, &number)?).ok()?;
            if id == 0 {
                return None;
            }
            ids.push(id);
        }
    }
    Some(ids)
}

pub(super) fn prepare_start(
    options: &super::StartAppOptions,
    control: &RequestControl,
) -> Result<super::app_lifecycle::StartPlan, EngineError> {
    control.check_before_dispatch()?;
    let launch = system_launch_identity(&lifecycle_installed_path(&options.app)?)?;
    let candidates = NSRunningApplication::runningApplicationsWithBundleIdentifier(
        &NSString::from_str(&launch.bundle_id),
    )
    .iter()
    .filter_map(|native| application(&native).map(|app| (app, native)))
    .collect::<Vec<_>>();
    if candidates.len() > 1 {
        return Err(EngineError::ApplicationAmbiguous(candidates.len()));
    }
    let running = candidates
        .into_iter()
        .next()
        .map(|(_, native)| system_identity_from_handle(&native))
        .transpose()?;
    if running
        .as_ref()
        .is_some_and(|running| running.executable != launch.executable)
    {
        return Err(EngineError::ElementChanged);
    }
    let app = running
        .as_ref()
        .map(|running| running.app.clone())
        .unwrap_or_else(|| RunningApplication {
            pid: 0,
            name: Path::new(&launch.path)
                .file_stem()
                .map(|name| name.to_string_lossy().into_owned())
                .unwrap_or_default(),
            bundle_id: Some(launch.bundle_id.clone()),
            active: false,
            activation_policy: ActivationPolicy::Regular,
        });
    system_allowed(&app)?;
    let documents = lifecycle_documents(options.open.as_deref(), &launch)?;
    let baseline_window_ids = if running.is_some() {
        observed_windows(app.pid, &[], &HashMap::new())
            .into_iter()
            .map(|window| window.window_id)
            .collect()
    } else {
        Vec::new()
    };
    let wait_window_ids = if running.is_some() {
        launch_wait_window_ids(app.pid)
    } else {
        Some(Vec::new())
    };
    Ok(super::app_lifecycle::StartPlan {
        launch,
        running,
        app,
        documents,
        baseline_window_ids,
        wait_window_ids,
    })
}
