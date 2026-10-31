    static WEB_ACCESSIBILITY: OnceLock<Mutex<HashMap<i32, WebAccessibilityStatus>>> =
        OnceLock::new();

    fn enable_chromium_accessibility(
        app: &RunningApplication,
        root: &AXUIElement,
        budget: &mut NativeAxReadBudget,
    ) -> Option<WebAccessibilityStatus> {
        if !matches!(pointer_app_kind(app).ok(), Some(PointerAppKind::Chromium)) {
            return None;
        }
        let statuses = WEB_ACCESSIBILITY.get_or_init(|| Mutex::new(HashMap::new()));
        {
            let mut statuses = statuses
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            if let Some(status) = statuses.get(&app.pid) {
                return Some(status.clone());
            }
            // Mark before IPC so concurrent observations cannot reset the renderer flag.
            statuses.insert(
                app.pid,
                WebAccessibilityStatus {
                    manual_accessibility: "requesting".to_string(),
                    enhanced_user_interface: None,
                    requested_once: true,
                },
            );
        }
        let true_value = CFBoolean::true_value().into_CFType();
        let manual_attribute: AXAttribute<CFType> =
            AXAttribute::new(&CFString::new("AXManualAccessibility"));
        let manual = budget
            .read(root, || {
                root.set_attribute(&manual_attribute, true_value.clone())
            })
            .is_some();
        let enhanced = if manual {
            None
        } else {
            let enhanced_attribute: AXAttribute<CFType> =
                AXAttribute::new(&CFString::new("AXEnhancedUserInterface"));
            let accepted = budget
                .read(root, || {
                    root.set_attribute(&enhanced_attribute, true_value.clone())
                })
                .is_some();
            Some(if accepted {
                "accepted".to_string()
            } else {
                "requested".to_string()
            })
        };
        let status = WebAccessibilityStatus {
            manual_accessibility: if manual {
                "accepted".to_string()
            } else {
                "refused".to_string()
            },
            enhanced_user_interface: enhanced,
            requested_once: true,
        };
        statuses
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .insert(app.pid, status.clone());
        Some(status)
    }
