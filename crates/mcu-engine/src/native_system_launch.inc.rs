fn system_launch_identity(path: &str) -> Result<LaunchIdentity, EngineError> {
    use std::os::unix::fs::MetadataExt;
    let invalid = || {
        EngineError::InvalidInput("launch requires an existing absolute .app bundle with a regular executable and no redirected bundle paths".to_string())
    };
    let path = Path::new(path);
    if !path.is_absolute() || path.extension().is_none_or(|value| value != "app") {
        return Err(invalid());
    }
    let canonical = std::fs::canonicalize(path).map_err(|_| invalid())?;
    if canonical != path {
        return Err(invalid());
    }
    let info_path = canonical.join("Contents/Info.plist");
    let metadata = std::fs::symlink_metadata(&info_path).map_err(|_| invalid())?;
    if !metadata.is_file() || metadata.len() > 1_048_576 {
        return Err(invalid());
    }
    let url = CFURL::from_path(&canonical, true).ok_or_else(invalid)?;
    let raw = unsafe { CFBundleCopyInfoDictionaryForURL(url.as_concrete_TypeRef()) };
    if raw.is_null() {
        return Err(invalid());
    }
    let info: CFDictionary<CFString, CFType> = unsafe { CFDictionary::wrap_under_create_rule(raw) };
    let bundle_id = dictionary_string(&info, &CFString::new("CFBundleIdentifier"))
        .filter(|value| !value.is_empty() && value.len() <= 255)
        .ok_or_else(invalid)?;
    let executable_name = dictionary_string(&info, &CFString::new("CFBundleExecutable"))
        .filter(|value| {
            !value.is_empty()
                && value.len() <= 255
                && !value.contains('/')
                && value != "."
                && value != ".."
        })
        .ok_or_else(invalid)?;
    if PROTECTED_EXECUTABLES
        .iter()
        .any(|(name, _)| *name == executable_name)
    {
        return Err(EngineError::ProtectedTarget("system_security".to_string()));
    }
    if dictionary_string(&info, &CFString::new("CFBundlePackageType")).as_deref() != Some("APPL") {
        return Err(invalid());
    }
    // Launch plans must obey the same regular-app restriction as live targets. A synthetic
    // RunningApplication cannot tell us that a bundle is an accessory/background process.
    for key in ["LSUIElement", "LSBackgroundOnly"] {
        if let Some(value) = info.find(CFString::new(key)) {
            let background: bool = value.downcast::<CFBoolean>().ok_or_else(invalid)?.into();
            if background {
                return Err(EngineError::ProtectedTarget(
                    "unsupported_system_surface".to_string(),
                ));
            }
        }
    }
    let executable = canonical.join("Contents/MacOS").join(executable_name);
    if std::fs::canonicalize(&executable).map_err(|_| invalid())? != executable {
        return Err(invalid());
    }
    let mut files = Vec::new();
    for item in [&canonical, &info_path, &executable] {
        let metadata = std::fs::symlink_metadata(item).map_err(|_| invalid())?;
        if metadata.file_type().is_symlink() {
            return Err(invalid());
        }
        files.push(LaunchFileIdentity {
            device: metadata.dev(),
            inode: metadata.ino(),
            size: metadata.len(),
            modified: (metadata.mtime(), metadata.mtime_nsec()),
            changed: (metadata.ctime(), metadata.ctime_nsec()),
            mode: metadata.mode(),
            owner: (metadata.uid(), metadata.gid()),
        });
    }
    let executable_metadata = std::fs::metadata(&executable).map_err(|_| invalid())?;
    if !executable_metadata.is_file() || executable_metadata.mode() & 0o111 == 0 {
        return Err(invalid());
    }
    let policy = policy_snapshot()?;
    let category = match info.find(CFString::new("LSApplicationCategoryType")) {
        None => None,
        Some(value) => Some(
            value
                .downcast::<CFString>()
                .ok_or_else(|| {
                    policy_failure(
                        "policy_category_unavailable",
                        "Launch app category is malformed; nothing was launched",
                    )
                })?
                .to_string(),
        ),
    };
    if policy.blocked_apps.contains(&bundle_id)
        || (policy.block_password_managers && PASSWORD_MANAGERS.contains(&bundle_id.as_str()))
        || policy
            .blocked_apps
            .contains(&format!("path:{}", executable.display()))
        || (category.as_deref() == Some("public.app-category.finance") && policy.block_finance)
        || (category.as_deref() == Some("public.app-category.developer-tools")
            && policy.block_developer_tools)
    {
        return Err(EngineError::UserBlocked);
    }
    Ok(LaunchIdentity {
        path: canonical.to_string_lossy().into_owned(),
        bundle_id,
        executable: executable.to_string_lossy().into_owned(),
        files,
    })
}

fn system_running_bundle(bundle: &str) -> Option<RunningApplication> {
    NSRunningApplication::runningApplicationsWithBundleIdentifier(&NSString::from_str(bundle))
        .iter()
        .find_map(|app| application(&app))
}

// This helper never owns the launched application: killing/reaping only the exact Child
// avoids replaying or attempting to roll back a possibly committed LaunchServices request.
struct SystemLaunchChild(std::process::Child);

impl Drop for SystemLaunchChild {
    fn drop(&mut self) {
        if !matches!(self.0.try_wait(), Ok(Some(_))) {
            let _ = self.0.kill();
        }
        let _ = self.0.wait();
    }
}

fn system_start(
    launch: &LaunchIdentity,
    control: &RequestControl,
    checkpoint: &impl Fn() -> Result<(), EngineError>,
    launched: &impl Fn(&RunningApplication),
) -> Result<(AppIdentity, objc2::rc::Retained<NSRunningApplication>), EngineError> {
    use std::process::{Command, Stdio};
    let dispatched_at = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_err(|_| EngineError::SystemOutcomeUnknown("launch_clock_unavailable".to_string()))?
        .as_secs_f64();
    // -n prevents LaunchServices from reopening a process that races the final preflight.
    let mut command = Command::new("/usr/bin/open");
    command
        .args(["-g", "-n", "-a", &launch.path])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    // Final bundle/Workspace validation may have blocked since the earlier checkpoint. Authority
    // is already consumed, so refuse conservatively as unknown before spawning any native action.
    checkpoint().map_err(|error| EngineError::SystemOutcomeUnknown(error.code().to_string()))?;
    let mut child =
        SystemLaunchChild(command.spawn().map_err(|_| {
            EngineError::SystemOutcomeUnknown("launch_dispatch_failed".to_string())
        })?);
    let deadline = Instant::now() + Duration::from_secs(5);
    let mut enrolled: Option<AppIdentity> = None;
    loop {
        if let Err(error) = control.check_after_dispatch().and_then(|()| checkpoint()) {
            return Err(EngineError::SystemOutcomeUnknown(error.code().to_string()));
        }
        match child.0.try_wait() {
            Ok(Some(status)) if !status.success() => {
                return Err(EngineError::SystemOutcomeUnknown(
                    "launch_services_failed".to_string(),
                ));
            }
            Err(_) => {
                return Err(EngineError::SystemOutcomeUnknown(
                    "launch_status_unavailable".to_string(),
                ));
            }
            _ => {}
        }
        let candidates = NSRunningApplication::runningApplicationsWithBundleIdentifier(
            &NSString::from_str(&launch.bundle_id),
        )
        .iter()
        .filter_map(|native| application(&native).map(|app| (app, native)))
        .collect::<Vec<_>>();
        if candidates.len() > 1 {
            return Err(EngineError::SystemOutcomeUnknown(
                "launched_identity_ambiguous".to_string(),
            ));
        }
        if let Some((app, native)) = candidates.into_iter().next() {
            if executable_path(app.pid).as_deref() != Some(launch.executable.as_str()) {
                return Err(EngineError::SystemOutcomeUnknown(
                    "launched_identity_mismatch".to_string(),
                ));
            }
            let identity = system_identity_from_handle(&native)
                .map_err(|error| EngineError::SystemOutcomeUnknown(error.code().to_string()))?;
            if identity.launched_at < dispatched_at
                || enrolled.as_ref().is_some_and(|expected| {
                    expected.app.pid != identity.app.pid
                        || expected.launched_at != identity.launched_at
                        || expected.executable != identity.executable
                })
            {
                return Err(EngineError::SystemOutcomeUnknown(
                    "launched_identity_changed".to_string(),
                ));
            }
            if enrolled.is_none() {
                launched(&app);
                enrolled = Some(identity.clone());
            }
            let finished = native.isFinishedLaunching();
            if finished {
                checkpoint()
                    .map_err(|error| EngineError::SystemOutcomeUnknown(error.code().to_string()))?;
                system_revalidate_handle(&identity, &native)
                    .map_err(|error| EngineError::SystemOutcomeUnknown(error.code().to_string()))?;
                return Ok((identity, native));
            }
        } else if enrolled.is_some() {
            return Err(EngineError::SystemOutcomeUnknown(
                "launched_process_exited".to_string(),
            ));
        }
        if Instant::now() >= deadline {
            return Err(EngineError::SystemOutcomeUnknown(
                "launch_unconfirmed".to_string(),
            ));
        }
        std::thread::sleep(Duration::from_millis(20));
    }
}
