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
        budget: &'a mut NativeAxReadBudget,
        options: &'a ObserveOptions,
        rows: &'a mut Vec<ObservedElement>,
        truncated: &'a mut bool,
        wanted: Option<&'a str>,
        selected: &'a mut Option<AXUIElement>,
        deadline: Instant,
        seen: &'a mut HashSet<CFHashCode>,
        prior_child_counts: Option<&'a HashMap<String, usize>>,
        control: Option<&'a RequestControl>,
        cancelled: &'a mut Option<EngineError>,
    }

    include!("native_observation_fair.inc.rs");
    include!("native_observation_blocker_fields.inc.rs");

    fn visit_observation_node(
        element: &AXUIElement,
        depth: usize,
        parent_id: Option<&str>,
        traversal: &mut Traversal<'_>,
        deferred: &mut DeferredObservationQueue,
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
        if traversal.budget.exhausted() {
            *traversal.truncated = true;
            return;
        }
        let strikes = traversal.budget.timed_out();
        let role = traversal
            .budget
            .read_structural(element, false, || element.role())
            .map(|value| value.to_string());
        if role.is_none() {
            if traversal.budget.timed_out() > strikes {
                *traversal.truncated = true;
            }
            return;
        }
        let id = stable_element_id(traversal.pid, element);
        let subrole = traversal
            .budget
            .read(element, || element.subrole())
            .map(|value| value.to_string());
        let secure = subrole.as_deref() == Some(kAXSecureTextFieldSubrole);
        // A secure element is a leaf for observation. Never ask it for AXValue or descendants: a
        // custom accessibility implementation must not get another opportunity to expose a secret.
        // A prior zero-child row is evidence for this exact stable element. Populated prior
        // nodes still require AXChildren, even if their role normally describes a leaf.
        let allow_absent_children = !traversal.budget.strict
            || match traversal
                .prior_child_counts
                .and_then(|counts| counts.get(&id))
            {
                Some(0) => true,
                Some(_) => false,
                None => role.as_deref().is_some_and(permits_absent_children),
            };
        let children = (!secure)
            .then(|| {
                traversal
                    .budget
                    .read_structural(element, allow_absent_children, || element.children())
            })
            .flatten();
        let child_count = children
            .as_ref()
            .and_then(|value| usize::try_from(value.len()).ok())
            .unwrap_or(0);
        let raw_value = (!secure)
            .then(|| traversal.budget.read(element, || element.value()))
            .flatten();
        let value_fingerprint = raw_value.as_ref()
            .and_then(|value| value.clone().downcast::<CFString>())
            .map(|value| type_value_fingerprint(&value.to_string()));
        let value = if secure {
            Some("[REDACTED]".to_string())
        } else {
            raw_value.and_then(scalar_value)
        };
        let text = (role.as_deref() == Some("AXStaticText"))
            .then(|| value.clone())
            .flatten();
        let modal = (traversal.options.include_blockers
            && role
                .as_deref()
                .is_some_and(|role| matches!(role, "AXWindow" | "AXSheet")))
            .then(|| {
                let attribute = AXAttribute::<CFType>::new(&CFString::new("AXModal"));
                traversal
                    .budget
                    .read(element, || element.attribute(&attribute))
                    .and_then(|value| value.downcast::<CFBoolean>())
                    .map(bool::from)
            })
            .flatten();
        let (default_button, cancel_button, remote_owner) =
            observation_blocker_fields(traversal, element, role.as_deref(), modal.is_some());
        let settable = (!secure
            && role
                .as_deref()
                .is_some_and(may_have_settable_value))
        .then(|| {
            traversal
                .budget
                .read(element, || element.is_settable(&AXAttribute::value()))
        })
        .flatten();
        let selected_text_range = (!secure && role.as_deref().is_some_and(may_have_text_selection))
            .then(|| {
                ax_range_budgeted(
                    element,
                    kAXSelectedTextRangeAttribute,
                    traversal.budget,
                )
            })
            .flatten();
        let title = traversal
            .budget
            .read(element, || element.title())
            .map(|value| value.to_string());
        let description = traversal
            .budget
            .read(element, || element.description())
            .map(|value| value.to_string());
        let identifier = traversal
            .budget
            .read(element, || element.identifier())
            .map(|value| value.to_string());
        let actions = role
            .as_deref()
            .filter(|role| row_reads_actions(role, identifier.as_deref()))
            .and_then(|_| traversal.budget.read(element, || element.action_names()))
            .map(|actions| {
                actions
                    .iter()
                    .take(32)
                    .map(|action| action.to_string().chars().take(128).collect())
                    .collect()
            })
            .unwrap_or_default();
        let enabled = traversal
            .budget
            .read(element, || element.enabled())
            .map(bool::from);
        let focused = traversal
            .budget
            .read(element, || element.focused())
            .map(bool::from);
        let element_frame = frame_budgeted(element, traversal.budget);
        if traversal.budget.timed_out() > strikes {
            *traversal.truncated = true;
            return;
        }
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
            title,
            text,
            value,
            value_fingerprint,
            secure,
            modal,
            settable,
            actions,
            selected_text_range,
            description,
            identifier,
            enabled,
            focused,
            child_count,
            frame: element_frame,
            default_button,
            cancel_button,
            remote_owner,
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
            for child in children.iter().take(OBSERVATION_FIRST_CHILDREN) {
                visit_observation_node(&child, depth + 1, Some(&id), traversal, deferred);
                if observation_walk_stopped(traversal) {
                    return;
                }
            }
            if child_count > OBSERVATION_FIRST_CHILDREN {
                deferred.push_back(DeferredObservationChildren {
                    parent_id: id,
                    parent_depth: depth,
                    children,
                });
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

    // Whether an observation read this row's action names; an unread row's empty list means nothing.
    // Text is the most common row, and a stock label declares nothing an agent needs. Only text an
    // app gave an identifier pays for this read; every row already read that identifier.
    fn row_reads_actions(role: &str, identifier: Option<&str>) -> bool {
        may_have_actions(role)
            || (role == "AXStaticText" && identifier.is_some_and(|id| !id.is_empty()))
    }

    fn may_have_actions(role: &str) -> bool {
        matches!(
            role,
            "AXButton"
                | "AXCheckBox"
                | "AXCell"
                | "AXComboBox"
                | "AXDisclosureTriangle"
                | "AXDockItem"
                // NSStepper: AXIncrement/AXDecrement live on the incrementor itself.
                | "AXIncrementor"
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

    fn permits_absent_children(role: &str) -> bool {
        matches!(
            role,
            "AXStaticText"
                | "AXButton"
                | "AXImage"
                | "AXValueIndicator"
                | "AXCheckBox"
                | "AXRadioButton"
                | "AXSlider"
                | "AXProgressIndicator"
                | "AXTextField"
                | "AXSearchField"
                | "AXSeparator"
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

    fn frame_budgeted(
        element: &AXUIElement,
        budget: &mut NativeAxReadBudget,
    ) -> Option<ElementFrame> {
        let position = ax_point_budgeted(element, kAXPositionAttribute, budget)?;
        let size = ax_size_budgeted(element, kAXSizeAttribute, budget)?;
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

    fn ax_point_budgeted(
        element: &AXUIElement,
        name: &'static str,
        budget: &mut NativeAxReadBudget,
    ) -> Option<CGPoint> {
        let attribute: AXAttribute<CFType> = AXAttribute::new(&CFString::from_static_string(name));
        let value = budget.read(element, || element.attribute(&attribute))?;
        let reference = value.as_CFTypeRef().cast_mut().cast() as AXValueRef;
        if unsafe { AXValueGetType(reference) } != kAXValueTypeCGPoint {
            return None;
        }
        let mut point = CGPoint::new(0.0, 0.0);
        unsafe {
            AXValueGetValue(
                reference,
                kAXValueTypeCGPoint,
                (&raw mut point).cast::<c_void>(),
            )
        }
        .then_some(point)
    }

    fn ax_size_budgeted(
        element: &AXUIElement,
        name: &'static str,
        budget: &mut NativeAxReadBudget,
    ) -> Option<CGSize> {
        let attribute: AXAttribute<CFType> = AXAttribute::new(&CFString::from_static_string(name));
        let value = budget.read(element, || element.attribute(&attribute))?;
        let reference = value.as_CFTypeRef().cast_mut().cast() as AXValueRef;
        if unsafe { AXValueGetType(reference) } != kAXValueTypeCGSize {
            return None;
        }
        let mut size = CGSize::new(0.0, 0.0);
        unsafe {
            AXValueGetValue(
                reference,
                kAXValueTypeCGSize,
                (&raw mut size).cast::<c_void>(),
            )
        }
        .then_some(size)
    }

    fn ax_range_budgeted(
        element: &AXUIElement,
        name: &'static str,
        budget: &mut NativeAxReadBudget,
    ) -> Option<TextRange> {
        let attribute: AXAttribute<CFType> = AXAttribute::new(&CFString::from_static_string(name));
        let value = budget.read(element, || element.attribute(&attribute))?;
        let reference = value.as_CFTypeRef().cast_mut().cast() as AXValueRef;
        if unsafe { AXValueGetType(reference) } != kAXValueTypeCFRange {
            return None;
        }
        let mut range = CFRange::init(0, 0);
        let decoded = unsafe {
            AXValueGetValue(
                reference,
                kAXValueTypeCFRange,
                (&raw mut range).cast::<c_void>(),
            )
        };
        if !decoded {
            return None;
        }
        Some(TextRange {
            location: usize::try_from(range.location).ok()?,
            length: usize::try_from(range.length).ok()?,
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

    fn application(app: &NSRunningApplication) -> Option<RunningApplication> {
        // NSWorkspace can retain a terminated entry after a same-bundle relaunch. Filter it
        // here so lists, frontmost lookup and query/PID resolution share the same live set.
        if app.isTerminated() {
            return None;
        }
        let activation_policy = match app.activationPolicy() {
            NSApplicationActivationPolicy::Regular => ActivationPolicy::Regular,
            NSApplicationActivationPolicy::Accessory => ActivationPolicy::Accessory,
            _ => return None,
        };
        let pid = app.processIdentifier();
        let name = app.localizedName()?.to_string();
        // isTerminated can lag a completed exit. Use the OS-only ESRCH check here so a
        // transiently missing AppKit PID lookup cannot hide a newly launching live app.
        if pid <= 0 || name.trim().is_empty() || app.isTerminated() || process_missing(pid) {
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
