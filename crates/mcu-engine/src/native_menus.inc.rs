    const MENU_COMMAND: u8 = 1;
    const MENU_SHIFT: u8 = 1 << 1;
    const MENU_OPTION: u8 = 1 << 2;
    const MENU_CONTROL: u8 = 1 << 3;
    const MENU_ITEM_BUDGET: usize = 3_000;
    const MENU_DEPTH_LIMIT: usize = 6;
    const MENU_READ_BUDGET: Duration = Duration::from_secs(2);

    #[derive(Clone, Debug, Eq, PartialEq)]
    struct MenuStroke {
        modifiers: u8,
        key: String,
        code: u16,
    }

    pub(super) struct PreparedMenuKey {
        app: RunningApplication,
        item: AXUIElement,
        path: Vec<String>,
        shortcut: Vec<MenuStroke>,
        target_was_background: bool,
        front_before: Option<i32>,
        started: Instant,
    }

    pub(super) fn prepare_menu_key(
        app: &RunningApplication,
        key: &str,
        mut checkpoint: impl FnMut() -> Result<(), EngineError>,
    ) -> Result<PreparedMenuKey, EngineError> {
        let started = Instant::now();
        if !permissions().accessibility {
            return Err(EngineError::AccessibilityNotAllowed);
        }
        let shortcut = parse_menu_shortcut(key)?;
        checkpoint()?;
        let root = AXUIElement::application(app.pid);
        root.set_messaging_timeout(2.0)
            .map_err(|error| EngineError::AccessibilityRead(error.to_string()))?;
        let bar = menu_element_attribute(&root, kAXMenuBarAttribute)
            .ok_or(EngineError::MenuBarUnavailable)?;
        let mut top_items = menu_children(&bar)?
            .into_iter()
            .filter(|item| menu_role(item).as_deref() == Some(kAXMenuBarItemRole))
            .collect::<Vec<_>>();
        if top_items
            .first()
            .is_some_and(|item| menu_title(item) == "Apple")
        {
            top_items.remove(0);
        }
        let deadline = Instant::now() + MENU_READ_BUDGET;
        let mut remaining = MENU_ITEM_BUDGET;
        let mut depth_skipped = false;
        for (top_index, top) in top_items.into_iter().enumerate() {
            checkpoint()?;
            let Some(menu) = menu_submenu(&top) else {
                continue;
            };
            let path = vec![bounded_menu_title(&top)];
            if let Some((item, path)) = find_menu_shortcut(
                &menu,
                &path,
                top_index,
                1,
                &shortcut,
                &mut remaining,
                deadline,
                &mut depth_skipped,
                &mut checkpoint,
            )? {
                let enabled = item.enabled().map_err(|_| EngineError::MenuSearchIncomplete)?;
                if !bool::from(enabled) {
                    return Err(EngineError::MenuItemDisabled(path.join(" > ")));
                }
                let front_before = super::app_activation::frontmost_pid();
                return Ok(PreparedMenuKey {
                    app: app.clone(),
                    item,
                    path,
                    shortcut,
                    target_was_background: front_before != Some(app.pid),
                    front_before,
                    started,
                });
            }
        }
        if depth_skipped {
            return Err(EngineError::MenuSearchIncomplete);
        }
        Err(EngineError::MenuShortcutNotFound(
            key.chars().take(128).collect(),
        ))
    }

    pub(super) fn press_prepared_menu_key(
        prepared: PreparedMenuKey,
        before_dispatch: impl FnOnce() -> Result<(), EngineError>,
    ) -> Result<ActionResult, EngineError> {
        // A shortcut can be rebound to a different command while retaining the same key.
        // Compare the exact retained leaf title before issuing the one AXPress.
        let title = prepared.item.title().map_err(|_| EngineError::MenuSearchIncomplete)?.to_string();
        if prepared.path.last() != Some(&title)
            || menu_role(&prepared.item).as_deref() != Some(kAXMenuItemRole)
            || menu_submenu(&prepared.item).is_some()
            || !menu_shortcut_matches(&prepared.item, &title, &prepared.shortcut)
        {
            return Err(EngineError::MenuChanged);
        }
        let enabled = prepared.item.enabled().map_err(|_| EngineError::MenuSearchIncomplete)?;
        if !bool::from(enabled) {
            return Err(EngineError::MenuItemDisabled(prepared.path.join(" > ")));
        }
        before_dispatch()?;
        prepared
            .item
            .perform_action(&CFString::from_static_string("AXPress"))
            .map_err(|error| EngineError::AccessibilityActionOutcomeUnknown(error.to_string()))?;
        std::thread::sleep(Duration::from_millis(100));
        let mut result = action_result(
            prepared.app,
            "menu",
            "AXMenuItemPress",
            prepared.started,
        );
        result.key_route = Some(KeyRouteResult {
            route: KeyRoute::Menu,
            menu_path: Some(prepared.path),
            target_was_background: prepared.target_was_background,
            frontmost_changed: prepared.front_before != super::app_activation::frontmost_pid(),
        });
        Ok(result)
    }

    #[allow(clippy::too_many_arguments)]
    fn find_menu_shortcut(
        menu: &AXUIElement,
        parent_path: &[String],
        top_index: usize,
        depth: usize,
        shortcut: &[MenuStroke],
        remaining: &mut usize,
        deadline: Instant,
        depth_skipped: &mut bool,
        checkpoint: &mut impl FnMut() -> Result<(), EngineError>,
    ) -> Result<Option<(AXUIElement, Vec<String>)>, EngineError> {
        for item in menu_children(menu)? {
            checkpoint()?;
            if *remaining == 0 || Instant::now() >= deadline {
                return Err(EngineError::MenuSearchIncomplete);
            }
            *remaining -= 1;
            if menu_role(&item).as_deref() != Some(kAXMenuItemRole) {
                continue;
            }
            let title = bounded_menu_title(&item);
            let mut path = parent_path.to_vec();
            path.push(title.clone());
            if top_index == 0 && path.get(1).is_some_and(|name| name == "Services") {
                continue;
            }
            if let Some(submenu) = menu_submenu(&item) {
                if depth < MENU_DEPTH_LIMIT {
                    if let Some(found) = find_menu_shortcut(
                        &submenu,
                        &path,
                        top_index,
                        depth + 1,
                        shortcut,
                        remaining,
                        deadline,
                        depth_skipped,
                        checkpoint,
                    )? {
                        return Ok(Some(found));
                    }
                } else {
                    *depth_skipped = true;
                }
            } else if menu_shortcut_matches(&item, &title, shortcut) {
                return Ok(Some((item, path)));
            }
        }
        Ok(None)
    }

    fn menu_shortcut_matches(
        item: &AXUIElement,
        title: &str,
        shortcut: &[MenuStroke],
    ) -> bool {
        if title_menu_shortcut(title).as_deref() == Some(shortcut) {
            return true;
        }
        let [stroke] = shortcut else {
            return false;
        };
        let mut expected_mask = 0_i64;
        if stroke.modifiers & MENU_SHIFT != 0 {
            expected_mask |= 1;
        }
        if stroke.modifiers & MENU_OPTION != 0 {
            expected_mask |= 2;
        }
        if stroke.modifiers & MENU_CONTROL != 0 {
            expected_mask |= 4;
        }
        if stroke.modifiers & MENU_COMMAND == 0 {
            expected_mask |= 8;
        }
        if menu_number_attribute(item, kAXMenuItemCmdModifiersAttribute).unwrap_or(0)
            != expected_mask
        {
            return false;
        }
        let character = menu_string_attribute(item, kAXMenuItemCmdCharAttribute);
        if stroke.key.chars().count() == 1 {
            return character
                .is_some_and(|value| value.to_lowercase() == stroke.key.to_lowercase());
        }
        if menu_number_attribute(item, kAXMenuItemCmdVirtualKeyAttribute)
            == Some(i64::from(stroke.code))
        {
            return true;
        }
        character
            .and_then(|value| value.chars().next())
            .is_some_and(|character| function_character(&stroke.key) == Some(character as u32))
    }

    fn parse_menu_shortcut(key: &str) -> Result<Vec<MenuStroke>, EngineError> {
        if key.len() > 128 {
            return Err(EngineError::UnsupportedKey("shortcut_too_long".to_string()));
        }
        let parts = key.split_whitespace().collect::<Vec<_>>();
        if parts.is_empty() || parts.len() > 4 {
            return Err(EngineError::UnsupportedKey(
                key.chars().take(64).collect(),
            ));
        }
        let mut strokes = Vec::with_capacity(parts.len());
        for part in parts {
            strokes.push(parse_menu_stroke(part)?);
        }
        if strokes
            .first()
            .is_none_or(|stroke| stroke.modifiers == 0)
        {
            return Err(EngineError::MenuShortcutNotFound(
                key.chars().take(128).collect(),
            ));
        }
        Ok(strokes)
    }

    fn parse_menu_stroke(value: &str) -> Result<MenuStroke, EngineError> {
        let parts = value.split('+').collect::<Vec<_>>();
        if parts.is_empty()
            || parts.len() > 5
            || parts.iter().any(|part| part.is_empty())
        {
            return Err(EngineError::UnsupportedKey(
                value.chars().take(64).collect(),
            ));
        }
        let mut modifiers = 0_u8;
        for part in &parts[..parts.len() - 1] {
            let bit = menu_modifier(part).ok_or_else(|| {
                EngineError::UnsupportedKey(part.chars().take(64).collect())
            })?;
            if modifiers & bit != 0 {
                return Err(EngineError::UnsupportedKey(
                    "duplicate_modifier".to_string(),
                ));
            }
            modifiers |= bit;
        }
        let key = canonical_menu_key(parts[parts.len() - 1]);
        let code = key_code(&key)
            .ok_or_else(|| EngineError::UnsupportedKey(key.chars().take(64).collect()))?;
        Ok(MenuStroke {
            modifiers,
            key,
            code,
        })
    }

    fn title_menu_shortcut(title: &str) -> Option<Vec<MenuStroke>> {
        let trimmed = title.trim();
        let body = trimmed.strip_suffix(']')?;
        let open = body.rfind(" [")?;
        let encoded = &body[open + 2..];
        let mut strokes = Vec::new();
        for part in encoded.split_whitespace() {
            let mut modifiers = 0_u8;
            let mut rest = part;
            loop {
                let first = rest.chars().next()?;
                let bit = match first {
                    '⌘' => MENU_COMMAND,
                    '⇧' => MENU_SHIFT,
                    '⌥' => MENU_OPTION,
                    '⌃' => MENU_CONTROL,
                    _ => break,
                };
                modifiers |= bit;
                rest = &rest[first.len_utf8()..];
            }
            if rest.is_empty() {
                return None;
            }
            let key = canonical_menu_key(rest);
            let code = key_code(&key)?;
            strokes.push(MenuStroke {
                modifiers,
                key,
                code,
            });
        }
        if strokes
            .first()
            .is_none_or(|stroke| stroke.modifiers == 0)
        {
            return None;
        }
        Some(strokes)
    }

    fn menu_modifier(value: &str) -> Option<u8> {
        Some(match value.to_ascii_lowercase().as_str() {
            "cmd" | "command" | "meta" | "super" => MENU_COMMAND,
            "shift" => MENU_SHIFT,
            "alt" | "option" => MENU_OPTION,
            "ctrl" | "control" => MENU_CONTROL,
            _ => return None,
        })
    }

    fn canonical_menu_key(value: &str) -> String {
        match value.to_lowercase().as_str() {
            "↑" => "up".to_string(),
            "↓" => "down".to_string(),
            "←" => "left".to_string(),
            "→" => "right".to_string(),
            "↩" | "⏎" | "enter" => "return".to_string(),
            "⌫" | "backspace" => "delete".to_string(),
            "⌦" => "forwarddelete".to_string(),
            "⇥" => "tab".to_string(),
            "⎋" | "esc" => "escape".to_string(),
            "␣" => "space".to_string(),
            normalized => normalized.to_string(),
        }
    }

    fn function_character(key: &str) -> Option<u32> {
        Some(match key {
            "up" => 0xF700,
            "down" => 0xF701,
            "left" => 0xF702,
            "right" => 0xF703,
            "forwarddelete" => 0xF728,
            "home" => 0xF729,
            "end" => 0xF72B,
            "pageup" => 0xF72C,
            "pagedown" => 0xF72D,
            "return" => 0x0D,
            "tab" => 0x09,
            "escape" => 0x1B,
            "delete" => 0x08,
            "space" => 0x20,
            _ => return None,
        })
    }

    fn menu_element_attribute(element: &AXUIElement, name: &'static str) -> Option<AXUIElement> {
        let attribute: AXAttribute<CFType> =
            AXAttribute::new(&CFString::from_static_string(name));
        element.attribute(&attribute).ok()?.downcast::<AXUIElement>()
    }

    fn menu_string_attribute(element: &AXUIElement, name: &'static str) -> Option<String> {
        let attribute: AXAttribute<CFType> =
            AXAttribute::new(&CFString::from_static_string(name));
        element
            .attribute(&attribute)
            .ok()?
            .downcast::<CFString>()
            .map(|value| value.to_string())
    }

    fn menu_number_attribute(element: &AXUIElement, name: &'static str) -> Option<i64> {
        let attribute: AXAttribute<CFType> =
            AXAttribute::new(&CFString::from_static_string(name));
        element
            .attribute(&attribute)
            .ok()?
            .downcast::<CFNumber>()
            .and_then(|value| value.to_i64())
    }

    fn menu_children(element: &AXUIElement) -> Result<Vec<AXUIElement>, EngineError> {
        element
            .children()
            .map(|children| children.iter().map(|child| (*child).clone()).collect())
            .map_err(|error| EngineError::AccessibilityRead(error.to_string()))
    }

    fn menu_submenu(item: &AXUIElement) -> Option<AXUIElement> {
        item.children().ok()?.iter().find_map(|child| {
            (menu_role(&child).as_deref() == Some(kAXMenuRole)).then(|| (*child).clone())
        })
    }

    fn menu_role(element: &AXUIElement) -> Option<String> {
        element.role().ok().map(|value| value.to_string())
    }

    fn menu_title(element: &AXUIElement) -> String {
        element
            .title()
            .ok()
            .map_or_else(String::new, |value| value.to_string())
    }

    fn bounded_menu_title(element: &AXUIElement) -> String {
        menu_title(element).chars().take(300).collect()
    }
