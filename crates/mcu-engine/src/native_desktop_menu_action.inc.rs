// One action on one status item (docs/features/system-ui.md). Opening a menu starts tracking inside
// the owner, which then receives the user's keyboard and mouse input, so open, act and close all
// happen inside this one bounded call. The status-item press and the leaf press are never repeated.

/// The worker's own status item is described from in-process state; it has no list row to consume
/// and can never be acted on.
const DESKTOP_OWN_ITEM_ID: &str = "self";

#[derive(Default)]
struct DesktopMenuProgress {
    pressed_item: bool,
    menu_opened: bool,
    pressed_leaf: bool,
}

enum DesktopMenuState {
    Open(AXUIElement),
    Closed,
    /// The owner's main thread did not answer (it may still be preparing the menu), so "no menu"
    /// cannot be concluded.
    Unresponsive,
}

fn desktop_refusal(code: &str, message: &str) -> EngineError {
    EngineError::Remote {
        code: code.to_string(),
        message: message.to_string(),
        outcome: super::Outcome::Refused,
    }
}

impl DesktopOwner {
    fn act_desktop(
        &mut self,
        options: DesktopActionOptions,
        control: &RequestControl,
    ) -> Result<DesktopValue, EngineError> {
        desktop_require_ax()?;
        // The user's Pause explains why nothing ran, even for a list that Pause also invalidated.
        self.allowed(control, None)?;
        if options.item_id == DESKTOP_OWN_ITEM_ID {
            self.menu_lists.remove(&options.list_id);
            return Err(desktop_refusal(
                "self_target_refused",
                "macOS Computer Use's own status item is controlled by the user, not through this tool. Nothing was sent.",
            ));
        }
        if self.pending_menus.len() >= 32 {
            return Err(desktop_error("pending_menu_cleanup_required"));
        }
        let list = self
            .menu_lists
            .get(&options.list_id)
            .filter(|list| {
                list.session == control.session_id()
                    && list.created.elapsed() < Duration::from_secs(60)
            })
            .ok_or(EngineError::StaleObservation)?;
        let index = options
            .item_id
            .strip_prefix('i')
            .and_then(|id| id.parse::<usize>().ok())
            .and_then(|index| index.checked_sub(1))
            .ok_or(EngineError::StaleObservation)?;
        let item = list.items.get(index).ok_or(EngineError::StaleObservation)?;
        self.allowed(control, Some(&item.app))?;
        desktop_same_process(&item.identity)?;
        self.interventions.validate(&item.intervention)?;
        let _lock = super::action_lock::ActionLock::acquire_controlled(control)?;
        let mut budget = desktop_ax_budget(control);
        if desktop_item_signature(&item.element, &mut budget)? != item.signature {
            return Err(EngineError::ElementChanged);
        }
        if matches!(options.operation, DesktopMenuOperation::Open)
            && matches!(options.route, DesktopMenuRoute::AttachedMenu)
        {
            return Err(desktop_error("attached_menu_requires_select"));
        }
        let opening = matches!(options.route, DesktopMenuRoute::OpenMenu);
        if opening {
            self.foreground.authorize("status_item_menu")?;
        }
        if matches!(options.operation, DesktopMenuOperation::Select)
            && (options.path.is_empty()
                || options.path.len() > 8
                || options
                    .path
                    .iter()
                    .any(|title| title.is_empty() || title.len() > 2000))
        {
            return Err(desktop_error("invalid_menu_path"));
        }
        let started = Instant::now();
        let before = super::app_activation::frontmost_pid();
        let hardware = desktop_hardware_generation();
        // Consume before any AX action. A second call must obtain a fresh list, even on error.
        let mut list = self
            .menu_lists
            .remove(&options.list_id)
            .ok_or(EngineError::StaleObservation)?;
        let item = list.items.swap_remove(index);
        let checkpoint = || {
            control.check_after_dispatch()?;
            self.allowed(control, Some(&item.app))?;
            desktop_same_process(&item.identity)?;
            self.interventions.validate(&item.intervention)?;
            if desktop_hardware_generation() != hardware {
                return Err(EngineError::UserInterventionRequiresObservation);
            }
            if opening {
                self.foreground.authorize("status_item_menu")?;
            }
            if super::app_activation::frontmost_pid() != before {
                return Err(EngineError::ForegroundChanged);
            }
            Ok(())
        };
        let mut progress = DesktopMenuProgress::default();
        let result = (|| {
            checkpoint()?;
            let menu = if opening {
                let action = match options.action {
                    DesktopMenuAction::AXPress => "AXPress",
                    DesktopMenuAction::AXShowMenu => "AXShowMenu",
                };
                desktop_press_status_item(&item.element, action, &mut progress)?;
                let menu = desktop_wait_for_menu(&item.element, item.app.pid, &checkpoint)?;
                progress.menu_opened = menu.is_some();
                menu
            } else {
                Some(
                    command_menu_submenu(&mut budget, &item.element)?
                        .ok_or_else(|| desktop_error("status_item_menu_unavailable"))?,
                )
            };
            let mut budget = desktop_ax_budget(control);
            match (options.operation, menu) {
                (DesktopMenuOperation::Open, Some(menu)) => Ok(
                    json!({"menu":desktop_menu_rows(&menu,&mut budget,&mut 300,0)?,"status":"dispatched"}),
                ),
                (DesktopMenuOperation::Open, None) => Ok(json!({"status":"dispatched"})),
                (DesktopMenuOperation::Select, None) => Err(EngineError::Remote {
                    code: "menu_not_opened".into(),
                    message: "The status item was pressed but no menu opened; its own action may have run. Observe before acting; do not replay".into(),
                    outcome: super::Outcome::Unknown,
                }),
                (DesktopMenuOperation::Select, Some(menu)) => {
                    let leaf =
                        desktop_resolve_menu_path(&menu, &options.path, &mut budget, &checkpoint)?;
                    checkpoint()?;
                    progress.pressed_leaf = true;
                    leaf.perform_action(&CFString::from_static_string("AXPress"))
                        .map_err(|_| {
                            EngineError::AccessibilityActionOutcomeUnknown("AXPress".into())
                        })?;
                    // AppKit flashes the selection, closes the menu and runs the command. The press
                    // is committed; later input cannot undo it, so nothing aborts this wait.
                    if opening {
                        desktop_wait_for_menu_close(&item.element, item.app.pid);
                    }
                    Ok(json!({"status":"dispatched","path":options.path,"verified":false}))
                }
            }
        })();
        // Cleanup never depends on the request still being authorized. AXCancel, then an Escape
        // posted only to the owner PID; no global event reaches an unrelated foreground app.
        let closed_by = if progress.pressed_item {
            // A press that opened nothing yet may still open a menu late.
            let settle = result.is_err() || !progress.menu_opened;
            desktop_close_menu(&item.element, item.app.pid, settle)
        } else {
            Some("none")
        };
        let Some(closed_by) = closed_by else {
            self.pending_menus.push((control.session_id().into(), item));
            return Err(EngineError::Remote {
                code: "menu_cleanup_failed".into(),
                message: "The status-item menu is still open or its owner stopped answering. The user's next click closes an open menu. The outcome of any selection is uncertain; observe before deciding and do not replay".into(),
                outcome: super::Outcome::Unknown,
            });
        };
        let mut result = match result {
            Ok(result) => result,
            Err(error) if opening => return Err(desktop_menu_failure(error, &progress)),
            Err(error) => return Err(error),
        };
        let after = super::app_activation::frontmost_pid();
        result["closed"] = json!(true);
        result["menuClosed"] = json!(true);
        result["closedBy"] = json!(closed_by);
        result["frontmostBefore"] = json!(before);
        result["frontmostAfter"] = json!(after);
        result["frontmostUnchanged"] = json!(before == after);
        result["requiresObservation"] = json!(true);
        result["elapsedMs"] = json!(started.elapsed().as_millis() as u64);
        if opening {
            result["menuOpened"] = json!(progress.menu_opened);
        }
        result["message"] = json!(match (options.operation, opening, progress.menu_opened) {
            (DesktopMenuOperation::Select, false, _) =>
                "The menu item was pressed without opening a menu. Observe the owner app to verify the command's effect; do not replay.",
            (DesktopMenuOperation::Select, true, _) =>
                "The menu item was pressed and the menu is closed. Observe the owner app to verify the command's effect; do not replay.",
            (DesktopMenuOperation::Open, _, true) =>
                "The menu was read and closed without choosing an item. Use select with a title path to choose one.",
            (DesktopMenuOperation::Open, _, false) =>
                "The status item was pressed but no menu opened; its own action (for example a popover or window) may have run. Observe before acting; do not replay.",
        });
        Ok(result)
    }
}

// A press that stops at the 0.3 s messaging timeout is expected: a menu that opens synchronously
// keeps the request open until it closes. The menu frame decides, never this result by itself.
fn desktop_press_status_item(
    element: &AXUIElement,
    action: &str,
    progress: &mut DesktopMenuProgress,
) -> Result<(), EngineError> {
    element
        .set_messaging_timeout(0.3)
        .map_err(|error| EngineError::ActionPreparation(error.to_string()))?;
    progress.pressed_item = true;
    let result = element.perform_action(&CFString::new(action));
    if result.is_ok() || is_ax_cannot_complete(&result) {
        Ok(())
    } else {
        Err(EngineError::AccessibilityActionOutcomeUnknown(
            action.into(),
        ))
    }
}

fn desktop_wait_for_menu(
    item: &AXUIElement,
    pid: i32,
    checkpoint: &impl Fn() -> Result<(), EngineError>,
) -> Result<Option<AXUIElement>, EngineError> {
    let deadline = Instant::now() + Duration::from_millis(1500);
    loop {
        if let DesktopMenuState::Open(menu) = desktop_menu_state(item, pid) {
            return Ok(Some(menu));
        }
        checkpoint()?;
        if Instant::now() >= deadline {
            return Ok(None);
        }
        std::thread::sleep(Duration::from_millis(20));
    }
}

fn desktop_wait_for_menu_close(item: &AXUIElement, pid: i32) {
    let deadline = Instant::now() + Duration::from_millis(2500);
    while Instant::now() < deadline {
        if matches!(desktop_menu_state(item, pid), DesktopMenuState::Closed) {
            return;
        }
        std::thread::sleep(Duration::from_millis(30));
    }
}

fn desktop_resolve_menu_path(
    menu: &AXUIElement,
    path: &[String],
    budget: &mut NativeAxReadBudget,
    checkpoint: &impl Fn() -> Result<(), EngineError>,
) -> Result<AXUIElement, EngineError> {
    let mut current = menu.clone();
    for (level, title) in path.iter().enumerate() {
        checkpoint()?;
        let mut matches = Vec::new();
        for child in command_menu_children(budget, &current)? {
            if command_menu_role(budget, &child)? == "AXMenuItem"
                && command_menu_string(budget, &child, "AXTitle")?.as_deref()
                    == Some(title.as_str())
            {
                matches.push(child);
            }
        }
        if matches.len() > 1 {
            return Err(EngineError::AmbiguousMenuItem);
        }
        let child = matches.pop().ok_or(EngineError::MenuItemNotFound)?;
        // AX reports success for a press on a disabled item, so this is checked first.
        if system_bool(&child, "AXEnabled", budget) != Some(true) {
            return Err(desktop_error("menu_item_disabled"));
        }
        let submenu = command_menu_submenu(budget, &child)?;
        if level + 1 == path.len() {
            if submenu.is_some() {
                return Err(desktop_refusal(
                    "menu_item_has_submenu",
                    "This item opens a submenu; add the submenu item's title to the path. Nothing was pressed.",
                ));
            }
            return Ok(child);
        }
        current = submenu.ok_or(EngineError::MenuItemNotFound)?;
    }
    Err(desktop_error("invalid_menu_path"))
}

// The code stays. The message says the menu is closed, and an outcome stays unknown once a press
// that could have run a command was sent.
fn desktop_menu_failure(error: EngineError, progress: &DesktopMenuProgress) -> EngineError {
    if matches!(error, EngineError::Structured { .. }) {
        return error;
    }
    let code = error.code().to_owned();
    let display = error.to_string();
    let text = display
        .strip_prefix(&format!("{code}: "))
        .unwrap_or(&display)
        .trim_end_matches('.');
    let text = if progress.pressed_item {
        text.trim_end_matches("; nothing was sent")
    } else {
        text
    };
    let mut message = format!("{text}. The status-item menu is closed.");
    let own_action = progress.pressed_item && !progress.menu_opened;
    if progress.pressed_leaf {
        message.push_str(" The menu item was pressed, so its command may have run; do not replay.");
    } else if own_action && code != "menu_not_opened" {
        message.push_str(
            " The status item was pressed, so its own action may have run; do not replay.",
        );
    }
    let outcome = if progress.pressed_leaf || own_action {
        super::Outcome::Unknown
    } else {
        error.outcome()
    };
    EngineError::Remote {
        code,
        message,
        outcome,
    }
}

fn desktop_open_menu(
    item: &AXUIElement,
    pid: i32,
    budget: &mut NativeAxReadBudget,
) -> Result<Option<AXUIElement>, EngineError> {
    let on_screen = |menu: &AXUIElement, budget: &mut NativeAxReadBudget| {
        desktop_frame(menu, budget)
            .and_then(|frame| desktop_menu_display(frame).ok().flatten())
            .is_some()
    };
    if let Some(menu) = command_menu_submenu(budget, item)?
        && on_screen(&menu, budget)
    {
        return Ok(Some(menu));
    }
    for child in command_menu_children(budget, &AXUIElement::application(pid))? {
        // An unreadable sibling is not a menu (macOS 27 can fail plain attributes). A timed-out
        // owner is still reported below, because then no menu cannot be concluded.
        if command_menu_role(budget, &child).is_ok_and(|role| role == "AXMenu")
            && on_screen(&child, budget)
        {
            return Ok(Some(child));
        }
    }
    if budget.timed_out() > 0 {
        return Err(EngineError::MenuSearchIncomplete);
    }
    Ok(None)
}

fn desktop_menu_state(item: &AXUIElement, pid: i32) -> DesktopMenuState {
    let mut budget = NativeAxReadBudget::successor(Instant::now() + Duration::from_millis(500));
    budget.per_read = Duration::from_millis(250);
    match desktop_open_menu(item, pid, &mut budget) {
        Ok(Some(menu)) => DesktopMenuState::Open(menu),
        Ok(None) => DesktopMenuState::Closed,
        Err(_) => DesktopMenuState::Unresponsive,
    }
}

fn desktop_post_escape(pid: i32) {
    if let Ok(source) = CGEventSource::new(CGEventSourceStateID::Private) {
        for down in [true, false] {
            if let Ok(event) = CGEvent::new_keyboard_event(source.clone(), 53, down) {
                event.post_to_pid(pid);
            }
        }
    }
}

// Closes any open menu of the item and returns how, or None when closure is unconfirmed. AppKit
// commits a pending selection when tracking ends, so this is never reported as a cancellation.
// With `settle`, a press may still be opening a menu: success needs the owner to answer with no
// open menu for 250 ms, and a menu that appears late is closed too.
fn desktop_close_menu(item: &AXUIElement, pid: i32, settle: bool) -> Option<&'static str> {
    let deadline = Instant::now() + Duration::from_millis(if settle { 3000 } else { 1500 });
    let mut closed_by = "menu";
    let (mut cancels, mut escapes) = (0, 0);
    let mut quiet_since = None;
    while Instant::now() < deadline {
        if process_terminated(pid) {
            return Some(closed_by);
        }
        match desktop_menu_state(item, pid) {
            DesktopMenuState::Open(menu) => {
                quiet_since = None;
                if cancels < 2 {
                    let _ = menu.set_messaging_timeout(0.3);
                    let _ = menu.perform_action(&CFString::from_static_string("AXCancel"));
                    let _ = menu.set_messaging_timeout(0.0);
                    cancels += 1;
                    closed_by = "AXCancel";
                } else if escapes < 2 {
                    desktop_post_escape(pid);
                    escapes += 1;
                    closed_by = "escape";
                }
                std::thread::sleep(Duration::from_millis(150));
                continue;
            }
            DesktopMenuState::Closed => {
                let since = *quiet_since.get_or_insert_with(Instant::now);
                if !settle || since.elapsed() >= Duration::from_millis(250) {
                    return Some(closed_by);
                }
            }
            DesktopMenuState::Unresponsive => quiet_since = None,
        }
        std::thread::sleep(Duration::from_millis(50));
    }
    matches!(desktop_menu_state(item, pid), DesktopMenuState::Closed).then_some(closed_by)
}
