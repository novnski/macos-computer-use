    const MAX_STABLE_ELEMENT_IDS: usize = 50_000;
    static STABLE_ELEMENT_IDS: OnceLock<Mutex<StableElementIds>> = OnceLock::new();

    #[derive(Default)]
    struct StableElementIds {
        next: u64,
        entries: Vec<(i32, StableAxElement, String)>,
    }

    struct StableAxElement(AXUIElement);

    // SAFETY: AXUIElementRef is an immutable retained Core Foundation reference. macOS AX calls
    // are thread-safe; access to these retained references is serialized by STABLE_ELEMENT_IDS.
    unsafe impl Send for StableAxElement {}

    struct Traversal<'a> {
        pid: i32,
        options: &'a ObserveOptions,
        rows: &'a mut Vec<ObservedElement>,
        truncated: &'a mut bool,
        wanted: Option<&'a str>,
        selected: &'a mut Option<AXUIElement>,
        deadline: Instant,
        seen: &'a mut HashSet<CFHashCode>,
        control: Option<&'a RequestControl>,
        cancelled: &'a mut Option<EngineError>,
    }

    fn visit(
        element: &AXUIElement,
        depth: usize,
        parent_id: Option<&str>,
        traversal: &mut Traversal<'_>,
    ) {
        if let Some(control) = traversal.control
            && let Err(error) = control.check_before_dispatch()
        {
            *traversal.cancelled = Some(error);
            return;
        }
        let now = Instant::now();
        if traversal.rows.len() >= traversal.options.limit || now >= traversal.deadline {
            *traversal.truncated = true;
            return;
        }
        // SAFETY: the retained AXUIElement is a Core Foundation object alive for this call.
        let identity = unsafe { CFHash(element.as_CFTypeRef()) };
        if !traversal.seen.insert(identity) {
            return;
        }
        let remaining = traversal.deadline.saturating_duration_since(now);
        let per_read = AX_READ_TIMEOUT.min(remaining).as_secs_f32().max(0.01);
        if element.set_messaging_timeout(per_read).is_err() {
            *traversal.truncated = true;
            return;
        }
        let role = element.role().ok().map(|value| value.to_string());
        let subrole = element.subrole().ok().map(|value| value.to_string());
        let secure = subrole.as_deref() == Some(kAXSecureTextFieldSubrole);
        // A secure element is a leaf for observation. Never ask it for AXValue or descendants: a
        // custom accessibility implementation must not get another opportunity to expose a secret.
        let children = (!secure).then(|| element.children().ok()).flatten();
        let child_count = children
            .as_ref()
            .and_then(|value| usize::try_from(value.len()).ok())
            .unwrap_or(0);
        let value = if secure {
            Some("[REDACTED]".to_string())
        } else {
            element.value().ok().and_then(scalar_value)
        };
        let text = (role.as_deref() == Some("AXStaticText"))
            .then(|| value.clone())
            .flatten();
        let settable = (!secure
            && role
                .as_deref()
                .is_some_and(may_have_settable_value))
        .then(|| element.is_settable(&AXAttribute::value()).ok())
        .flatten();
        let actions = role
            .as_deref()
            .filter(|role| may_have_actions(role))
            .and_then(|_| element.action_names().ok())
            .map(|actions| {
                actions
                    .iter()
                    .take(32)
                    .map(|action| action.to_string().chars().take(128).collect())
                    .collect()
            })
            .unwrap_or_default();
        let selected_text_range = (!secure && role.as_deref().is_some_and(may_have_text_selection))
            .then(|| ax_range(element, kAXSelectedTextRangeAttribute))
            .flatten();
        let id = stable_element_id(traversal.pid, element);
        if traversal.wanted == Some(id.as_str()) {
            *traversal.selected = Some(element.clone());
        }
        traversal.rows.push(ObservedElement {
            id: id.clone(),
            identity_hash: identity as u64,
            depth,
            parent_id: parent_id.map(str::to_string),
            role,
            subrole,
            title: element.title().ok().map(|value| value.to_string()),
            text,
            value,
            secure,
            settable,
            actions,
            selected_text_range,
            description: element.description().ok().map(|value| value.to_string()),
            identifier: element.identifier().ok().map(|value| value.to_string()),
            enabled: element.enabled().ok().map(bool::from),
            focused: element.focused().ok().map(bool::from),
            child_count,
            frame: frame(element),
        });
        if traversal.wanted.is_some() && traversal.selected.is_some() {
            return;
        }
        if depth >= traversal.options.max_depth {
            if child_count > 0 {
                *traversal.truncated = true;
            }
            return;
        }
        if let Some(children) = children {
            for child in children.iter() {
                visit(&child, depth + 1, Some(&id), traversal);
                if traversal.cancelled.is_some() {
                    break;
                }
                if traversal.wanted.is_some() && traversal.selected.is_some() {
                    break;
                }
                if traversal.rows.len() >= traversal.options.limit {
                    *traversal.truncated = true;
                    break;
                }
            }
        }
    }

    fn stable_element_id(pid: i32, element: &AXUIElement) -> String {
        let mut registry = STABLE_ELEMENT_IDS
            .get_or_init(|| Mutex::new(StableElementIds::default()))
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if let Some((_, _, id)) = registry.entries.iter().find(|(entry_pid, entry, _)| {
            *entry_pid == pid
                && unsafe { CFEqual(entry.0.as_CFTypeRef(), element.as_CFTypeRef()) != 0 }
        }) {
            return id.clone();
        }
        if registry.entries.len() >= MAX_STABLE_ELEMENT_IDS {
            registry.entries.clear();
        }
        registry.next = registry.next.wrapping_add(1).max(1);
        let id = format!("r{}", registry.next);
        registry
            .entries
            .push((pid, StableAxElement(element.clone()), id.clone()));
        id
    }

    fn scalar_value(value: CFType) -> Option<String> {
        if let Some(value) = value.clone().downcast::<CFString>() {
            return Some(value.to_string().chars().take(4_000).collect());
        }
        if let Some(value) = value.clone().downcast::<CFBoolean>() {
            return Some(bool::from(value).to_string());
        }
        value
            .downcast::<CFNumber>()
            .and_then(|number| number.to_f64())
            .filter(|number| number.is_finite())
            .map(|number| number.to_string())
    }

    fn may_have_actions(role: &str) -> bool {
        matches!(
            role,
            "AXButton"
                | "AXCheckBox"
                | "AXCell"
                | "AXComboBox"
                | "AXDisclosureTriangle"
                | "AXLink"
                | "AXMenuItem"
                | "AXPopUpButton"
                | "AXRadioButton"
                | "AXRow"
                | "AXSlider"
                | "AXTab"
                | "AXTextArea"
                | "AXTextField"
        )
    }

    fn may_have_text_selection(role: &str) -> bool {
        matches!(
            role,
            "AXComboBox" | "AXSearchField" | "AXTextArea" | "AXTextField"
        )
    }

    fn may_have_settable_value(role: &str) -> bool {
        matches!(
            role,
            "AXCheckBox"
                | "AXComboBox"
                | "AXPopUpButton"
                | "AXRadioButton"
                | "AXSlider"
                | "AXTextArea"
                | "AXTextField"
        )
    }

    fn frame(element: &AXUIElement) -> Option<ElementFrame> {
        let position = ax_point(element, kAXPositionAttribute)?;
        let size = ax_size(element, kAXSizeAttribute)?;
        if !position.x.is_finite()
            || !position.y.is_finite()
            || !size.width.is_finite()
            || !size.height.is_finite()
            || size.width < 0.0
            || size.height < 0.0
        {
            return None;
        }
        Some(ElementFrame {
            x: position.x,
            y: position.y,
            width: size.width,
            height: size.height,
        })
    }

    fn ax_point(element: &AXUIElement, name: &'static str) -> Option<CGPoint> {
        let attribute: AXAttribute<CFType> = AXAttribute::new(&CFString::from_static_string(name));
        let value = element.attribute(&attribute).ok()?;
        use core_foundation::base::TCFType as _;
        let reference = value.as_CFTypeRef().cast_mut().cast() as AXValueRef;
        // SAFETY: `value` is a retained CF object and remains alive through this function.
        if unsafe { AXValueGetType(reference) } != kAXValueTypeCGPoint {
            return None;
        }
        let mut point = CGPoint::new(0.0, 0.0);
        // SAFETY: the AX value type was checked as CGPoint and `point` is valid writable storage.
        unsafe {
            AXValueGetValue(
                reference,
                kAXValueTypeCGPoint,
                (&raw mut point).cast::<c_void>(),
            )
        }
        .then_some(point)
    }

    fn ax_size(element: &AXUIElement, name: &'static str) -> Option<CGSize> {
        let attribute: AXAttribute<CFType> = AXAttribute::new(&CFString::from_static_string(name));
        let value = element.attribute(&attribute).ok()?;
        use core_foundation::base::TCFType as _;
        let reference = value.as_CFTypeRef().cast_mut().cast() as AXValueRef;
        // SAFETY: `value` is a retained CF object and remains alive through this function.
        if unsafe { AXValueGetType(reference) } != kAXValueTypeCGSize {
            return None;
        }
        let mut size = CGSize::new(0.0, 0.0);
        // SAFETY: the AX value type was checked as CGSize and `size` is valid writable storage.
        unsafe {
            AXValueGetValue(
                reference,
                kAXValueTypeCGSize,
                (&raw mut size).cast::<c_void>(),
            )
        }
        .then_some(size)
    }

    fn ax_range(element: &AXUIElement, name: &'static str) -> Option<TextRange> {
        let attribute: AXAttribute<CFType> = AXAttribute::new(&CFString::from_static_string(name));
        let value = element.attribute(&attribute).ok()?;
        let reference = value.as_CFTypeRef().cast_mut().cast() as AXValueRef;
        // SAFETY: `value` is retained through this function and the decoded type is checked first.
        if unsafe { AXValueGetType(reference) } != kAXValueTypeCFRange {
            return None;
        }
        let mut range = CFRange::init(0, 0);
        // SAFETY: the AX value type was checked as CFRange and `range` is writable storage.
        let decoded = unsafe {
            AXValueGetValue(
                reference,
                kAXValueTypeCFRange,
                (&raw mut range).cast::<c_void>(),
            )
        };
        let location = usize::try_from(range.location).ok()?;
        let length = usize::try_from(range.length).ok()?;
        decoded.then_some(TextRange { location, length })
    }

    fn application(app: &NSRunningApplication) -> Option<RunningApplication> {
        let activation_policy = match app.activationPolicy() {
            NSApplicationActivationPolicy::Regular => ActivationPolicy::Regular,
            NSApplicationActivationPolicy::Accessory => ActivationPolicy::Accessory,
            _ => return None,
        };
        let pid = app.processIdentifier();
        let name = app.localizedName()?.to_string();
        if pid <= 0 || name.trim().is_empty() {
            return None;
        }
        Some(RunningApplication {
            pid,
            name,
            bundle_id: app.bundleIdentifier().map(|value| value.to_string()),
            active: app.isActive(),
            activation_policy,
        })
    }
