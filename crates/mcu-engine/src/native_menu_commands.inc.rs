const MENU_COMMAND_DEPTH_LIMIT: usize = 8;

pub(super) struct PreparedMenuCommand {
    app: RunningApplication,
    chain: Vec<AXUIElement>,
    path: Vec<String>,
    front_before: Option<i32>,
    started: Instant,
}

// SAFETY: retained AXUIElementRefs support cross-thread reads. Each prepared value moves once
// through a channel and is never shared; workers only read it. Only the caller owns AXPress.
unsafe impl Send for PreparedMenuCommand {}

struct MenuListingWalk<'a, F: FnMut() -> Result<(), EngineError>> {
    rows: Vec<super::MenuRow>,
    options: &'a super::MenuListOptions,
    budget: NativeAxReadBudget,
    remaining: usize,
    truncated: bool,
    checkpoint: &'a mut F,
}

impl<F: FnMut() -> Result<(), EngineError>> MenuListingWalk<'_, F> {
    fn exhausted(&self) -> bool {
        self.rows.len() >= self.options.limit || self.remaining == 0 || self.budget.exhausted()
    }

    fn visit(&mut self) -> bool {
        if self.exhausted() {
            self.truncated = true;
            return false;
        }
        self.remaining -= 1;
        true
    }

    fn item(
        &mut self,
        item: AXUIElement,
        mut path: Vec<String>,
        app_menu: bool,
    ) -> Result<(), EngineError> {
        (self.checkpoint)()?;
        if self.rows.len() >= self.options.limit || self.budget.exhausted() {
            self.truncated = true;
            return Ok(());
        }
        let title = command_menu_string(&mut self.budget, &item, "AXTitle")?.unwrap_or_default();
        if title.chars().count() > 300 {
            self.truncated = true;
            return Ok(());
        }
        let submenu = command_menu_submenu(&mut self.budget, &item)?;
        // Hide app-menu submenus, including localized Services, to avoid a title bypass.
        if title.is_empty() || (app_menu && !path.is_empty() && submenu.is_some()) {
            return Ok(());
        }
        let depth = path.len();
        path.push(title.chars().take(300).collect());
        let enabled =
            command_menu_read(&mut self.budget, &item, || item.enabled())?.is_some_and(bool::from);
        let shortcut = command_menu_shortcut(&mut self.budget, &item, &title)?;
        let checked = command_menu_string(&mut self.budget, &item, "AXMenuItemMarkChar")?
            .is_some_and(|mark| !mark.is_empty());
        self.rows.push(super::MenuRow {
            path: path.clone(),
            title: title.chars().take(300).collect(),
            depth,
            enabled,
            shortcut,
            checked,
            has_submenu: submenu.is_some(),
        });
        if let Some(submenu) = submenu {
            if depth + 1 >= self.options.depth {
                self.truncated = true;
            } else {
                for child in command_menu_children(&mut self.budget, &submenu)? {
                    (self.checkpoint)()?;
                    if !self.visit() {
                        break;
                    }
                    if command_menu_role(&mut self.budget, &child)? == kAXMenuItemRole {
                        self.item(child, path.clone(), app_menu)?;
                    }
                }
            }
        }
        Ok(())
    }
}

pub(super) fn list_app_menu(
    app: &RunningApplication,
    options: &super::MenuListOptions,
    deadline: Instant,
    mut checkpoint: impl FnMut() -> Result<(), EngineError>,
) -> Result<super::MenuListing, EngineError> {
    checkpoint()?;
    // Reserve room to return a cooperative between-read truncation inside the caller's wall.
    let read_deadline = deadline
        .checked_sub(Duration::from_millis(25))
        .unwrap_or(deadline);
    let mut budget = NativeAxReadBudget::successor(read_deadline);
    let (_, tops) = command_menu_tops(app, &mut budget)?;
    let background = super::app_activation::frontmost_pid() != Some(app.pid);
    let mut walk = MenuListingWalk {
        rows: Vec::new(),
        options,
        budget,
        remaining: MENU_ITEM_BUDGET,
        truncated: false,
        checkpoint: &mut checkpoint,
    };
    let mut saw_app_menu = false;
    for top in tops {
        (walk.checkpoint)()?;
        if !walk.visit() {
            break;
        }
        if command_menu_role(&mut walk.budget, &top)? != kAXMenuBarItemRole {
            continue;
        }
        let app_menu = !saw_app_menu;
        saw_app_menu = true;
        let title = command_menu_string(&mut walk.budget, &top, "AXTitle")?.unwrap_or_default();
        if options.menu.as_ref().is_some_and(|name| name != &title) {
            continue;
        }
        walk.item(top, Vec::new(), app_menu)?;
    }
    Ok(super::MenuListing {
        focus_guard_events:Vec::new(),
        app: app.clone(),
        items: walk.rows,
        background,
        truncated: walk.truncated,
    })
}

fn find_menu_path(
    app: &RunningApplication,
    path: &[String],
    deadline: Instant,
    mut checkpoint: impl FnMut() -> Result<(), EngineError>,
) -> Result<Vec<AXUIElement>, EngineError> {
    checkpoint()?;
    if path.first().is_some_and(|title| title == "Apple") {
        return Err(EngineError::MenuItemProtected);
    }
    let mut budget = NativeAxReadBudget::successor(deadline);
    let (bar, mut siblings) = command_menu_tops(app, &mut budget)?;
    let mut app_menu = false;
    let mut remaining = MENU_ITEM_BUDGET;
    let mut chain = vec![bar];
    for (depth, name) in path.iter().enumerate() {
        checkpoint()?;
        let mut matched = None;
        let mut saw_app_menu = false;
        // Scan every sibling before selecting, so a late duplicate never authorizes a press.
        for item in siblings {
            checkpoint()?;
            if depth >= MENU_COMMAND_DEPTH_LIMIT || budget.exhausted() || remaining == 0 {
                return Err(EngineError::MenuSearchIncomplete);
            }
            remaining -= 1;
            let role = command_menu_role(&mut budget, &item)?;
            if role
                != if depth == 0 {
                    kAXMenuBarItemRole
                } else {
                    kAXMenuItemRole
                }
            {
                continue;
            }
            let first_top = !saw_app_menu;
            saw_app_menu = true;
            if command_menu_string(&mut budget, &item, "AXTitle")?.as_ref() == Some(name) {
                if matched.is_some() {
                    return Err(EngineError::AmbiguousMenuItem);
                }
                if depth == 0 {
                    app_menu = first_top;
                }
                matched = Some(item);
            }
        }
        let item = matched.ok_or(EngineError::MenuItemNotFound)?;
        let submenu = command_menu_submenu(&mut budget, &item)?;
        if app_menu && depth == 1 && submenu.is_some() {
            return Err(EngineError::MenuItemProtected);
        }
        if !command_menu_read(&mut budget, &item, || item.enabled())?.is_some_and(bool::from) {
            return Err(EngineError::MenuItemDisabled(path[..=depth].join(" > ")));
        }
        chain.push(item);
        if depth + 1 == path.len() {
            if depth == 0 || submenu.is_some() {
                return Err(EngineError::MenuItemNotCommand);
            }
            return Ok(chain);
        }
        let submenu = submenu.ok_or(EngineError::MenuItemNotFound)?;
        chain.push(submenu.clone());
        siblings = command_menu_children(&mut budget, &submenu)?;
    }
    Err(EngineError::MenuItemNotFound)
}

pub(super) fn prepare_menu_command(
    app: &RunningApplication,
    path: &[String],
    deadline: Instant,
    checkpoint: impl FnMut() -> Result<(), EngineError>,
) -> Result<PreparedMenuCommand, EngineError> {
    let started = Instant::now();
    let chain = find_menu_path(app, path, deadline, checkpoint)?;
    Ok(PreparedMenuCommand {
        app: app.clone(),
        chain,
        path: path.to_vec(),
        front_before: super::app_activation::frontmost_pid(),
        started,
    })
}

pub(super) fn revalidate_menu_command(
    prepared: PreparedMenuCommand,
    deadline: Instant,
    mut checkpoint: impl FnMut() -> Result<(), EngineError>,
) -> Result<PreparedMenuCommand, EngineError> {
    checkpoint()?;
    let current = find_menu_path(&prepared.app, &prepared.path, deadline, &mut checkpoint)
        .map_err(|error| match error {
            EngineError::MenuItemNotFound | EngineError::AmbiguousMenuItem => {
                EngineError::MenuChanged
            }
            other => other,
        })?;
    if current.len() != prepared.chain.len()
        || current
            .iter()
            .zip(&prepared.chain)
            .any(|(now, before)| unsafe { CFEqual(now.as_CFTypeRef(), before.as_CFTypeRef()) == 0 })
    {
        return Err(EngineError::MenuChanged);
    }
    checkpoint()?;
    Ok(PreparedMenuCommand {
        chain: current,
        ..prepared
    })
}

pub(super) fn press_prepared_menu_command(
    prepared: PreparedMenuCommand,
    mut before_dispatch: impl FnMut() -> Result<(), EngineError>,
) -> Result<super::ActionResult, EngineError> {
    let current = prepared.chain.last().ok_or(EngineError::MenuChanged)?;
    current
        .set_messaging_timeout(AX_READ_TIMEOUT.as_secs_f32())
        .map_err(|error| EngineError::ActionPreparation(error.to_string()))?;
    ensure_target_allowed(&prepared.app)?;
    before_dispatch()?;
    current
        .perform_action(&CFString::from_static_string("AXPress"))
        .map_err(|error| EngineError::AccessibilityActionOutcomeUnknown(error.to_string()))?;
    let mut result = action_result(
        prepared.app.clone(),
        "menu",
        "AXMenuItemPress",
        prepared.started,
    );
    result.key_route = Some(super::KeyRouteResult {
        route: super::KeyRoute::Menu,
        menu_path: Some(prepared.path),
        target_was_background: prepared.front_before != Some(prepared.app.pid),
        frontmost_changed: prepared.front_before != super::app_activation::frontmost_pid(),
    });
    Ok(result)
}
