// Ordinary clicks release synthetic focus before returning; a menu retains it for cleanup.
pub fn click(
    state: &StoredObservation,
    options: &ClickOptions,
    previous_pointer: Option<CGPoint>,
    expect_pointer: impl Fn(CGPoint),
    consume: impl FnOnce() -> Result<(), EngineError>,
    checkpoint: impl FnMut() -> Result<(), EngineError>,
) -> Result<ActionResult, EngineError> {
    click_with_retained_focus(state, options, previous_pointer, expect_pointer, consume, checkpoint, None)
}

// Pre-dispatch error variants can also surface at checkpoints after the menu opener.
// Do not carry their "nothing was sent" claim into an unknown-outcome result.
fn context_menu_after_opener_reason(error: &EngineError) -> String {
    match error {
        EngineError::UserInteractionActive(wait_ms) => format!(
            "External input interrupted the context-menu operation; wait at least {wait_ms} ms, then observe again."
        ),
        EngineError::UserInterventionRequiresObservation =>
            "External input interrupted the context-menu operation; observe again.".into(),
        _ => {
            let message = error.to_string();
            let lower = message.to_ascii_lowercase();
            if lower.contains("nothing was sent") || lower.contains("before dispatch") {
                format!("The context-menu operation stopped with {}.", error.code())
            } else {
                message
            }
        }
    }
}

#[allow(clippy::too_many_arguments)]
pub(super) fn context_menu(
    state: &StoredObservation,
    options: &ContextMenuOptions,
    previous_pointer: Option<CGPoint>,
    expect_pointer: impl Fn(CGPoint),
    consume: impl FnOnce() -> Result<(), EngineError>,
    mut checkpoint: impl FnMut() -> Result<(), EngineError>,
) -> Result<ActionResult, EngineError> {
    if options.path.as_ref().is_some_and(|path| {
        path.is_empty()
            || path.len() > 8
            || path
                .iter()
                .any(|title| title.trim().is_empty() || title.chars().count() > 300)
    }) {
        return Err(EngineError::InvalidInput(
            "context menu path must contain 1–8 nonempty titles of at most 300 characters".into(),
        ));
    }
    checkpoint()?;
    let observed = state
        .elements
        .iter()
        .find(|row| row.id == options.element_id);
    let listed =
        observed.is_some_and(|row| row.actions.iter().any(|action| action == "AXShowMenu"));
    // Observations skip the action read for most roles, such as an AXGroup view with a menu, so
    // such a row's empty list proves nothing. An explicit request then rests on the fresh list
    // below, checked before anything is consumed or sent. A row whose list was read must still
    // list the action, and auto never picks this route from an unread row.
    let unread = observed.is_some_and(|row| {
        !row.role
            .as_deref()
            .is_some_and(|role| row_reads_actions(role, row.identifier.as_deref()))
    });
    let use_show = matches!(options.menu_method, ContextMenuMethod::ShowMenu)
        || (matches!(options.menu_method, ContextMenuMethod::Auto) && listed);
    if use_show && !listed && !unread {
        return Err(EngineError::ActionUnsupported("AXShowMenu".into()));
    }
    let target = if use_show {
        Some(validated_target(state, &options.element_id)?)
    } else {
        None
    };
    if let Some(target) = &target
        && !target
            .element
            .action_names()
            .map_err(|e| EngineError::AccessibilityRead(e.to_string()))?
            .iter()
            .any(|action| action.to_string() == "AXShowMenu")
        {
            return Err(EngineError::ActionUnsupported("AXShowMenu".into()));
        }
    if context_find_menu(state.app.pid, None, &mut context_menu_budget(500)).is_some() {
        return Err(ax_primitive_error(
            "context_menu_already_open",
            "The app already shows a context menu. Close it and observe before trying again.",
            false,
        ));
    }
    let before = blocker_screen_windows()
        .into_iter()
        .filter(|window| window.pid == state.app.pid)
        .map(|window| window.id)
        .collect::<HashSet<_>>();
    let front_before = super::app_activation::frontmost_pid();
    let pointer_before = hardware_pointer_location()?;
    let started = Instant::now();
    let mut opener_uncertain = false;
    let mut opener_ax_error = None;
    // Dropped after menu cleanup, including on error returns.
    let mut opener_focus = None;
    let mut result = if let Some(target) = target {
        target
            .element
            .set_messaging_timeout(0.3)
            .map_err(|e| EngineError::ActionPreparation(e.to_string()))?;
        consume()?;
        if let Err(error) = target.element.perform_action(&CFString::new("AXShowMenu")) {
            let code = precise_ax_code(&error);
            opener_ax_error = Some(code);
            // A timed-out opener can show its menu late, and AppKit returns -25205 after running
            // other AX handlers (docs/features/ax-actions.md). Find that menu; never replay.
            opener_uncertain =
                code == kAXErrorCannotComplete || code == kAXErrorAttributeUnsupported;
            if !opener_uncertain {
                let (closed, close_error) =
                    context_cleanup(&state.app, &before, None, Duration::ZERO);
                let mut failure = ax_primitive_error(
                    "accessibility_error",
                    format!("AXShowMenu failed: {error}; do not replay it."),
                    true,
                );
                if let EngineError::Structured { details, .. } = &mut failure {
                    details["contextMenu"] =
                        serde_json::json!({"closed":closed,"closeError":close_error,"chosen":null});
                }
                return Err(failure);
            }
        }
        action_result(target.app, &options.element_id, "AXShowMenu", started)
    } else {
        let click = ClickOptions {
            observation_id: options.observation_id.clone(),
            element_id: options.element_id.clone(),
            button: PointerButton::Right,
            count: 1,
            duration_ms: 0,
            pointer_route: PointerRouteRequest::Auto,
            delivery: options.delivery,
        };
        match self::click_with_retained_focus(
            state,
            &click,
            previous_pointer,
            expect_pointer,
            consume,
            &mut checkpoint,
            Some(&mut opener_focus),
        ) {
            Ok(result) => result,
            Err(error) => {
                let (closed, close_error) =
                    context_cleanup(&state.app, &before, None, Duration::ZERO);
                let mut failure = ax_primitive_error(
                    error.code(),
                    format!("{} The context-menu opener may have been dispatched; observe before deciding what happened and do not replay it. The context-menu cleanup {}.",
                        context_menu_after_opener_reason(&error),
                        if closed { "completed" } else { "could not confirm closure" }),
                    true,
                );
                if let EngineError::Structured { details, .. } = &mut failure {
                    details["contextMenu"] =
                        serde_json::json!({"closed":closed,"closeError":close_error,"chosen":null});
                }
                return Err(failure);
            }
        }
    };
    let mut menu = None;
    let mut chosen: Option<Vec<String>> = None;
    let mut attempted: Option<Vec<String>> = None;
    let mut items = Vec::new();
    let mut truncated = false;
    let mut shown_after = 0;
    let operation = (|| -> Result<(), EngineError> {
        while started.elapsed() < Duration::from_millis(1500) {
            checkpoint()?;
            menu = context_find_menu(state.app.pid, Some(&before), &mut context_menu_budget(250));
            if menu.is_some() {
                shown_after = started.elapsed().as_millis() as u64;
                break;
            }
            std::thread::sleep(Duration::from_millis(30));
        }
        let open=menu.as_ref().ok_or_else(||ax_primitive_error("context_menu_not_shown","No accessible context menu appeared within 1.5 seconds. Observe the app; do not replay the opener.",true))?;
        let mut remaining = 400;
        items = context_rows(
            open,
            0,
            &mut remaining,
            &mut context_menu_budget(1500),
            &mut truncated,
        );
        checkpoint()?;
        if let Some(path) = &options.path {
            let item = context_path(open, path, &mut context_menu_budget(1500), &mut checkpoint)?;
            // Re-resolve after reading the full path: changing sibling lists or disabled state
            // cannot redirect an item chosen by a stale menu reference.
            let current = context_path(open, path, &mut context_menu_budget(700), &mut checkpoint)?;
            if !same_ax_element(&item, &current) {
                return Err(EngineError::MenuChanged);
            }
            checkpoint()?;
            attempted = Some(path.clone());
            current
                .set_messaging_timeout(0.5)
                .map_err(|e| ax_primitive_error("accessibility_error", e.to_string(), true))?;
            current.perform_action(&CFString::new("AXPress")).map_err(|e|ax_primitive_error("accessibility_error",format!("Context menu selection may have reached the app: {e}; do not replay it."),true))?;
            chosen = Some(path.clone());
        }
        Ok(())
    })();
    // A cancelled opener can expose its menu a little later. Look for that same call's popup
    // without choosing anything, then clean it up even though normal dispatch is now stopped.
    if menu.is_none() && operation.is_err() {
        while started.elapsed() < Duration::from_millis(1500) {
            menu = context_find_menu(state.app.pid, Some(&before), &mut context_menu_budget(150));
            if menu.is_some() {
                break;
            }
            std::thread::sleep(Duration::from_millis(30));
        }
    }
    let windows=blocker_screen_windows().into_iter().filter(|window|window.pid==state.app.pid&&!before.contains(&window.id)).take(16).map(|window|serde_json::json!({"windowId":window.id,"pid":window.pid,"layer":window.layer,"bounds":precise_frame_json(window.bounds)})).collect::<Vec<_>>();
    let (closed, close_error) = context_cleanup(
        &state.app,
        &before,
        menu.as_ref(),
        if chosen.is_some() {
            Duration::from_millis(300)
        } else {
            Duration::ZERO
        },
    );
    let final_check = checkpoint();
    let pointer_after = hardware_pointer_location().ok();
    let report = serde_json::json!({"method":if use_show{"show_menu"}else{"right_click"},"items":items,"truncated":truncated,"chosen":chosen,"selectionAttempted":attempted,"closed":closed,"openMs":started.elapsed().as_millis() as u64,"shownAfterMs":shown_after,"menuSeen":menu.is_some(),"foundBy":if menu.is_some(){Some("accessibility")}else{None},"menuWindows":windows,"frontmostChanged":super::app_activation::frontmost_pid()!=front_before,"pointerMoved":pointer_after.is_some_and(|p|(p.x-pointer_before.x).abs()>0.5||(p.y-pointer_before.y).abs()>0.5),"closeError":close_error,"lateMenuPossible":opener_uncertain&&menu.is_none(),"openerAxError":opener_ax_error});
    if let Err(error) = operation.and(final_check) {
        let mut failure = ax_primitive_error(
            error.code(),
            format!(
                "{} The context-menu opener may have been dispatched. The context menu cleanup {}. Observe before deciding what happened; do not replay this action.",
                context_menu_after_opener_reason(&error),
                if closed {
                    "completed"
                } else {
                    "could not confirm closure"
                }
            ),
            true,
        );
        if let EngineError::Structured { details, .. } = &mut failure {
            details["contextMenu"] = report;
        }
        return Err(failure);
    }
    if !closed {
        let mut failure = ax_primitive_error(
            "context_menu_not_closed",
            "The context menu may still be open; observe it before another action.",
            true,
        );
        if let EngineError::Structured { details, .. } = &mut failure {
            details["contextMenu"] = report;
        }
        return Err(failure);
    }
    result.action = "ContextMenu".into();
    result.context_menu = Some(report);
    Ok(result)
}
