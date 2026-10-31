fn input_marker_exists(path: &Path) -> Option<bool> {
    match std::fs::metadata(path) {
        Ok(value) => Some(value.is_file()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Some(false),
        Err(_) => None,
    }
}

fn classify_app_input(identity: &InputPolicyIdentity) -> Option<AppInputPolicy> {
    let Some(path) = identity.bundle_path.as_deref() else {
        return Some(AppInputPolicy {
            kind: PointerAppKind::Appkit,
            global_pointer: false,
            gtk: false,
        });
    };
    let root = Path::new(path);
    let frameworks = root.join("Contents/Frameworks");
    let global_pointer = ["libvclplug_osxlo.dylib", "libvcllo.dylib"]
        .iter()
        .map(|name| input_marker_exists(&frameworks.join(name)))
        .collect::<Option<Vec<_>>>()?
        .into_iter()
        .any(|exists| exists);
    let gtk = [
        "Contents/Resources/lib/libgtk-3.0.dylib",
        "Contents/Frameworks/libgtk-3.0.dylib",
        "Contents/Resources/lib/libgtk-4.1.dylib",
        "Contents/Resources/lib/libgtk-quartz-2.0.0.dylib",
        "Contents/Frameworks/libgtk-quartz-2.0.0.dylib",
    ]
    .iter()
    .map(|name| input_marker_exists(&root.join(name)))
    .collect::<Option<Vec<_>>>()?
    .into_iter()
    .any(|exists| exists);
    let chromium = classify_chromium_frameworks(&frameworks)?;
    Some(AppInputPolicy {
        kind: if chromium {
            PointerAppKind::Chromium
        } else {
            PointerAppKind::Appkit
        },
        global_pointer,
        gtk,
    })
}

fn classify_chromium_frameworks(path: &Path) -> Option<bool> {
    let entries = match std::fs::read_dir(path) {
        Ok(entries) => entries,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Some(false),
        Err(_) => return None,
    };
    let mut incomplete = false;
    for (index, entry) in entries.enumerate() {
        if index >= 4096 {
            return None;
        }
        let entry = match entry {
            Ok(entry) => entry,
            Err(_) => {
                incomplete = true;
                continue;
            }
        };
        let name = entry.file_name();
        let Some(name) = name.to_str() else {
            incomplete = true;
            continue;
        };
        if matches!(
            name,
            "Electron Framework.framework" | "Chromium Embedded Framework.framework"
        ) || name.ends_with(".app") && name.contains("Helper (Renderer)")
        {
            return Some(true);
        }
        if !name.ends_with(".framework") {
            continue;
        }
        match chromium_versions_marker(&entry.path().join("Versions")) {
            Some(true) => return Some(true),
            Some(false) => {}
            None => incomplete = true,
        }
    }
    (!incomplete).then_some(false)
}

fn chromium_versions_marker(path: &Path) -> Option<bool> {
    let entries = match std::fs::read_dir(path) {
        Ok(entries) => entries,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Some(false),
        Err(_) => return None,
    };
    let mut incomplete = false;
    for (index, entry) in entries.enumerate() {
        if index >= 64 {
            return None;
        }
        let entry = match entry {
            Ok(entry) => entry,
            Err(_) => {
                incomplete = true;
                continue;
            }
        };
        let path = entry.path().join("Helpers");
        let helpers = match std::fs::read_dir(&path) {
            Ok(helpers) => helpers,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => continue,
            Err(_) => {
                incomplete = true;
                continue;
            }
        };
        for (index, helper) in helpers.enumerate() {
            if index >= 512 {
                return None;
            }
            let helper = match helper {
                Ok(helper) => helper,
                Err(_) => {
                    incomplete = true;
                    continue;
                }
            };
            let name = helper.file_name();
            let Some(name) = name.to_str() else {
                incomplete = true;
                continue;
            };
            if name.ends_with(".app") && name.contains("Helper (Renderer)") {
                return Some(true);
            }
        }
    }
    (!incomplete).then_some(false)
}
