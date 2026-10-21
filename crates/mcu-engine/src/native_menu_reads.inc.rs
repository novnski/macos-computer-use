// Strict, deadline-bound reads: failed structure reads never authorize a leaf press.
fn command_menu_read<T>(
    budget: &mut NativeAxReadBudget,
    item: &AXUIElement,
    operation: impl FnMut() -> Result<T, accessibility::Error>,
) -> Result<Option<T>, EngineError> {
    let result = budget.read_result(item, operation);
    if budget.exhausted() {
        return Err(EngineError::MenuSearchIncomplete);
    }
    match result {
        Some(Ok(value)) => Ok(Some(value)),
        Some(Err(error)) if is_absent_ax_attribute(&error) => Ok(None),
        _ => Err(EngineError::MenuSearchIncomplete),
    }
}

fn command_menu_string(
    budget: &mut NativeAxReadBudget,
    item: &AXUIElement,
    name: &'static str,
) -> Result<Option<String>, EngineError> {
    let attribute = AXAttribute::<CFType>::new(&CFString::from_static_string(name));
    command_menu_read(budget, item, || item.attribute(&attribute))?
        .map(|value| {
            value
                .downcast::<CFString>()
                .map(|value| value.to_string())
                .ok_or(EngineError::MenuSearchIncomplete)
        })
        .transpose()
}

fn command_menu_number(
    budget: &mut NativeAxReadBudget,
    item: &AXUIElement,
    name: &'static str,
) -> Result<Option<i64>, EngineError> {
    let attribute = AXAttribute::<CFType>::new(&CFString::from_static_string(name));
    command_menu_read(budget, item, || item.attribute(&attribute))?
        .map(|value| {
            value
                .downcast::<CFNumber>()
                .and_then(|value| value.to_i64())
                .ok_or(EngineError::MenuSearchIncomplete)
        })
        .transpose()
}

fn command_menu_children(
    budget: &mut NativeAxReadBudget,
    item: &AXUIElement,
) -> Result<Vec<AXUIElement>, EngineError> {
    Ok(
        command_menu_read(budget, item, || item.children())?.map_or_else(Vec::new, |children| {
            // One extra reference lets the walk detect overflow without cloning an unbounded
            // AX array. It can never authorize a match beyond the item budget.
            children
                .iter()
                .take(MENU_ITEM_BUDGET + 1)
                .map(|child| (*child).clone())
                .collect()
        }),
    )
}

fn command_menu_role(
    budget: &mut NativeAxReadBudget,
    item: &AXUIElement,
) -> Result<String, EngineError> {
    command_menu_read(budget, item, || item.role())?
        .map(|value| value.to_string())
        .ok_or(EngineError::MenuSearchIncomplete)
}

fn command_menu_submenu(
    budget: &mut NativeAxReadBudget,
    item: &AXUIElement,
) -> Result<Option<AXUIElement>, EngineError> {
    let mut submenu = None;
    let children = command_menu_children(budget, item)?;
    if children.len() > MENU_ITEM_BUDGET {
        return Err(EngineError::MenuSearchIncomplete);
    }
    for child in children {
        if command_menu_role(budget, &child)? == kAXMenuRole {
            if submenu.is_some() {
                return Err(EngineError::MenuSearchIncomplete);
            }
            submenu = Some(child);
        }
    }
    Ok(submenu)
}

fn command_menu_tops(
    app: &RunningApplication,
    budget: &mut NativeAxReadBudget,
) -> Result<(AXUIElement, Vec<AXUIElement>), EngineError> {
    if !permissions().accessibility {
        return Err(EngineError::AccessibilityNotAllowed);
    }
    ensure_target_allowed(app)?;
    if is_system_ui_surface(app) {
        return Err(EngineError::MenuItemProtected);
    }
    let root = AXUIElement::application(app.pid);
    let attribute = AXAttribute::<CFType>::new(&CFString::from_static_string(kAXMenuBarAttribute));
    let bar = command_menu_read(budget, &root, || root.attribute(&attribute))?
        .and_then(|value| value.downcast::<AXUIElement>())
        .ok_or(EngineError::MenuBarUnavailable)?;
    if command_menu_role(budget, &bar)? != "AXMenuBar" {
        return Err(EngineError::MenuSearchIncomplete);
    }
    // AppKit's first menu-bar child is Apple, including localized titles.
    // Keep raw sibling order for app-menu ownership and count every visited sibling in the walk.
    let children = command_menu_children(budget, &bar)?;
    if children.len() > MENU_ITEM_BUDGET {
        return Err(EngineError::MenuSearchIncomplete);
    }
    Ok((bar, children.into_iter().skip(1).collect()))
}

fn command_menu_shortcut(
    budget: &mut NativeAxReadBudget,
    item: &AXUIElement,
    title: &str,
) -> Result<Option<String>, EngineError> {
    let display = |stroke: &MenuStroke| {
        let mut labels = Vec::new();
        if stroke.modifiers & MENU_CONTROL != 0 {
            labels.push("ctrl");
        }
        if stroke.modifiers & MENU_OPTION != 0 {
            labels.push("alt");
        }
        if stroke.modifiers & MENU_SHIFT != 0 {
            labels.push("shift");
        }
        if stroke.modifiers & MENU_COMMAND != 0 {
            labels.push("cmd");
        }
        labels.push(&stroke.key);
        labels.join("+")
    };
    if let Some(strokes) = title_menu_shortcut(title) {
        return Ok(Some(
            strokes.iter().map(display).collect::<Vec<_>>().join(" "),
        ));
    }
    let character =
        command_menu_string(budget, item, kAXMenuItemCmdCharAttribute)?.unwrap_or_default();
    let code = command_menu_number(budget, item, kAXMenuItemCmdVirtualKeyAttribute)?;
    let special = [
        "up",
        "down",
        "left",
        "right",
        "return",
        "tab",
        "escape",
        "delete",
        "forwarddelete",
        "home",
        "end",
        "pageup",
        "pagedown",
    ]
    .into_iter()
    .find(|key| {
        code.is_some_and(|code| key_code(key).map(i64::from) == Some(code))
            || character
                .chars()
                .next()
                .is_some_and(|ch| function_character(key) == Some(ch as u32))
    });
    let key = special
        .map(str::to_string)
        .unwrap_or_else(|| canonical_menu_key(&character));
    if key.is_empty() {
        return Ok(None);
    }
    let mask = command_menu_number(budget, item, kAXMenuItemCmdModifiersAttribute)?.unwrap_or(0);
    let mut modifiers = 0;
    if mask & 4 != 0 {
        modifiers |= MENU_CONTROL;
    }
    if mask & 2 != 0 {
        modifiers |= MENU_OPTION;
    }
    if mask & 1 != 0 || character.chars().next().is_some_and(char::is_uppercase) {
        modifiers |= MENU_SHIFT;
    }
    if mask & 8 == 0 {
        modifiers |= MENU_COMMAND;
    }
    Ok(Some(display(&MenuStroke {
        modifiers,
        key,
        code: 0,
    })))
}
