static CAPTURE_PRIVACY_WRITE: Mutex<()> = Mutex::new(());
fn capture_privacy_dictionary() -> Result<CFDictionary<CFString, CFType>, EngineError> {
    let domain = CFString::new(&settings_domain());
    let key = CFString::new("ConsentApps");
    unsafe {
        if core_foundation_sys::preferences::CFPreferencesAppSynchronize(
            domain.as_concrete_TypeRef(),
        ) == 0
        {
            return Err(super::perception::error(
                "settings_read_failed",
                "Capture privacy preferences could not synchronize",
            ));
        }
        let raw =
            CFPreferencesCopyAppValue(key.as_concrete_TypeRef(), domain.as_concrete_TypeRef());
        if raw.is_null() {
            return Ok(CFDictionary::from_CFType_pairs(&[]));
        }
        let value = CFType::wrap_under_create_rule(raw);
        let dict = value.downcast::<CFDictionary>().ok_or_else(|| {
            super::perception::error(
                "settings_read_failed",
                "Capture privacy preferences contain an invalid dictionary",
            )
        })?;
        Ok(CFDictionary::wrap_under_get_rule(
            dict.as_concrete_TypeRef(),
        ))
    }
}
fn capture_dictionary_pairs(
    dictionary: &CFDictionary<CFString, CFType>,
) -> Vec<(CFString, CFType)> {
    let (keys, values) = dictionary.get_keys_and_values();
    keys.into_iter()
        .zip(values)
        .map(|(key, value)| unsafe {
            (
                CFString::wrap_under_get_rule(key.cast()),
                CFType::wrap_under_get_rule(value),
            )
        })
        .collect()
}
pub(super) fn operator_capture_privacy() -> Result<Vec<super::CapturePrivacySetting>, EngineError> {
    let dictionary = capture_privacy_dictionary()?;
    let mut rows = Vec::new();
    for (key, value) in capture_dictionary_pairs(&dictionary) {
        let Some(row) = value.downcast::<CFDictionary>() else {
            return Err(super::perception::error(
                "settings_read_failed",
                "Capture privacy row is invalid",
            ));
        };
        let row: CFDictionary<CFString, CFType> =
            unsafe { CFDictionary::wrap_under_get_rule(row.as_concrete_TypeRef()) };
        if let Some(value) = row.find(CFString::new("neverCapture")) {
            let excluded = value
                .downcast::<CFBoolean>()
                .map(bool::from)
                .ok_or_else(|| {
                    super::perception::error(
                        "settings_read_failed",
                        "Capture privacy exclusion must be a boolean",
                    )
                })?;
            rows.push(super::CapturePrivacySetting {
                key: key.to_string(),
                never_capture: excluded,
            });
        }
    }
    rows.sort_by(|a, b| a.key.cmp(&b.key));
    Ok(rows)
}
pub(super) fn operator_set_capture_excluded(key: &str, excluded: bool) -> Result<(), EngineError> {
    if key.is_empty() || key.len() > 4096 || key.contains('\0') {
        return Err(EngineError::InvalidInput(
            "Invalid capture privacy app key".into(),
        ));
    }
    let _guard = CAPTURE_PRIVACY_WRITE
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    let dictionary = capture_privacy_dictionary()?;
    let existing = dictionary.find(CFString::new(key));
    let row = if let Some(existing) = existing {
        let row = existing.downcast::<CFDictionary>().ok_or_else(|| {
            super::perception::error(
                "settings_read_failed",
                "Existing app privacy row is invalid; it was preserved",
            )
        })?;
        unsafe { CFDictionary::<CFString, CFType>::wrap_under_get_rule(row.as_concrete_TypeRef()) }
    } else {
        CFDictionary::from_CFType_pairs(&[])
    };
    let mut properties = capture_dictionary_pairs(&row);
    properties.retain(|(key, _)| key.to_string() != "neverCapture");
    properties.push((
        CFString::new("neverCapture"),
        CFBoolean::from(excluded).as_CFType(),
    ));
    let row = CFDictionary::from_CFType_pairs(&properties);
    let mut entries = capture_dictionary_pairs(&dictionary);
    entries.retain(|(entry, _)| entry.to_string() != key);
    entries.push((CFString::new(key), row.as_CFType()));
    let updated = CFDictionary::from_CFType_pairs(&entries);
    let domain = CFString::new(&settings_domain());
    let preference = CFString::new("ConsentApps");
    unsafe {
        core_foundation_sys::preferences::CFPreferencesSetAppValue(
            preference.as_concrete_TypeRef(),
            updated.as_CFTypeRef(),
            domain.as_concrete_TypeRef(),
        );
        if core_foundation_sys::preferences::CFPreferencesAppSynchronize(
            domain.as_concrete_TypeRef(),
        ) == 0
        {
            return Err(super::perception::error(
                "settings_write_failed",
                "Capture privacy settings could not synchronize; read back before deciding",
            ));
        }
    }
    let verified = operator_capture_privacy()?
        .iter()
        .any(|row| row.key == key && row.never_capture == excluded);
    if !verified {
        return Err(super::perception::error(
            "settings_write_unconfirmed",
            "Capture privacy exclusion could not be read back",
        ));
    }
    Ok(())
}
pub(super) fn perception_window_for_bounds(
    pid: i32,
    frame: ElementFrame,
) -> Result<u32, EngineError> {
    let matches = capture_candidates(pid)?
        .into_iter()
        .filter(|(_, bounds)| capture_frame_matches(frame, *bounds))
        .collect::<Vec<_>>();
    if matches.len() != 1 {
        return Err(EngineError::WindowNotFound);
    }
    Ok(matches[0].0)
}

pub(super) fn operator_classify_apps(
    apps: &[String],
) -> Result<Vec<serde_json::Value>, EngineError> {
    if apps.len() > 100
        || apps
            .iter()
            .any(|query| query.is_empty() || query.len() > 4096 || query.contains('\0'))
    {
        return Err(EngineError::InvalidInput(
            "Classify at most 100 bounded app identifiers".into(),
        ));
    }
    let mut result = Vec::new();
    for query in apps {
        let resolved = resolve_target_candidate(&AppTarget::Query {
            query: query.clone(),
        });
        let (app, running, installed) = match resolved {
            Ok(app) => (app, true, true),
            Err(EngineError::ApplicationNotFound) => {
                let installed = NSWorkspace::sharedWorkspace()
                    .URLForApplicationWithBundleIdentifier(&NSString::from_str(query))
                    .is_some();
                (
                    RunningApplication {
                        pid: 0,
                        name: query.clone(),
                        bundle_id: Some(query.clone()),
                        active: false,
                        activation_policy: ActivationPolicy::Accessory,
                    },
                    false,
                    installed,
                )
            }
            Err(error) => return Err(error),
        };
        let bundle = app.bundle_id.as_deref().unwrap_or_default();
        let category = if PASSWORD_MANAGERS.contains(&bundle) {
            "password_manager"
        } else if bundle == "com.apple.keychainaccess" {
            "keychain"
        } else if FINANCE_APPS.contains(&bundle) {
            "finance"
        } else if DEVELOPER_APPS.contains(&bundle) || bundle.starts_with("com.jetbrains.") {
            "developer_tools"
        } else if protected_kind(&app).is_some() {
            "protected_system"
        } else {
            "ordinary"
        };
        let excluded = capture_exclusion_reason(&app);
        let policy = policy_snapshot()?;
        let blocked = if policy.blocks_known(&app) {
            true
        } else if running {
            match policy_require_app(&app, None) {
                Ok(()) => false,
                Err(EngineError::UserBlocked) => true,
                Err(error) => return Err(error),
            }
        } else {
            false
        };
        result.push(serde_json::json!({"query":query,"key":if running{target_key(&app).unwrap_or_else(||query.clone())}else{query.clone()},"name":app.name,"bundleId":app.bundle_id,"pid":if running{Some(app.pid)}else{None},"running":running,"installed":installed,"category":category,"neverCapture":excluded.is_some(),"captureExclusionReason":excluded,"blocked":blocked,"protected":protected_kind(&app).is_some(),"approvalAuthority":"harness","harnessMode":"unknown"}));
    }
    Ok(result)
}
