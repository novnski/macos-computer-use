    // Return only a complete stored ancestry anchored at an app/window root. A partial
    // subtree observation keeps the general validator instead of assuming membership.
    fn typing_validation_path<'a>(
        state: &'a StoredObservation,
        element_id: &str,
    ) -> Option<Vec<&'a ObservedElement>> {
        let mut path = Vec::new();
        let mut current = Some(element_id);
        let mut seen = HashSet::new();
        while let Some(id) = current {
            if path.len() >= 64 || !seen.insert(id.to_string()) { return None; }
            let row = state.elements.iter().find(|row| row.id == id)?;
            path.push(row);
            current = row.parent_id.as_deref();
        }
        path.reverse();
        matches!(path.first()?.role.as_deref(), Some("AXWindow" | "AXApplication"))
            .then_some(path)
    }

    fn visit_typing_validation_path<'a>(
        path: &[&'a ObservedElement],
        root: &AXUIElement,
        traversal: &mut Traversal<'a>,
    ) -> Result<(), EngineError> {
        let expected_root = path.first().ok_or(EngineError::ElementChanged)?;
        let retained_root = wait_retained_element(traversal.pid, &expected_root.id)
            .ok_or(EngineError::ElementChanged)?;
        let mut current = if expected_root.role.as_deref() == Some("AXApplication") {
            // SAFETY: both references remain retained for this identity comparison.
            if unsafe { CFEqual(root.as_CFTypeRef(), retained_root.as_CFTypeRef()) } == 0 {
                return Err(EngineError::ElementChanged);
            }
            root.clone()
        } else {
            let mut windows = traversal.budget.read(root, || root.windows())
                .map(|windows| windows.iter().map(|window| window.clone()).collect::<Vec<_>>())
                .unwrap_or_default();
            if windows.is_empty()
                && let Some(window) = traversal.budget.read(root, || root.focused_window())
                    .or_else(|| traversal.budget.read(root, || root.main_window()))
            {
                windows.push(window);
            }
            windows.into_iter().find(|window| {
                // SAFETY: the live window and retained observed root both remain alive.
                (unsafe { CFEqual(window.as_CFTypeRef(), retained_root.as_CFTypeRef()) }) != 0
            }).ok_or(EngineError::ElementChanged)?
        };
        let mut parent_id = None;
        for (index, expected) in path.iter().enumerate() {
            if Instant::now() >= traversal.deadline { return Err(EngineError::ElementChanged); }
            traversal.wanted = Some(expected.id.as_str());
            *traversal.selected = None;
            let before = traversal.rows.len();
            // Asking for this exact row makes visit return before recursing into its
            // children. The normal reader still parses every identity/security field.
            visit(&current, index, parent_id, traversal);
            if traversal.rows.len() != before + 1 || traversal.selected.is_none()
                || traversal.rows.last().is_none_or(|row| row.id != expected.id)
                || !traversal.budget.structurally_complete()
            {
                return Err(EngineError::ElementChanged);
            }
            let Some(next) = path.get(index + 1) else { break };
            if traversal.rows.last().is_some_and(|row| row.secure) {
                return Err(EngineError::SecureField);
            }
            let retained_next = wait_retained_element(traversal.pid, &next.id)
                .ok_or(EngineError::ElementChanged)?;
            let children = traversal.budget.read_structural(&current, false, || current.children())
                .ok_or(EngineError::ElementChanged)?;
            let mut member = None;
            for child in children.iter() {
                if Instant::now() >= traversal.deadline { return Err(EngineError::ElementChanged); }
                // SAFETY: the live child and expected child references are retained.
                if unsafe { CFEqual(child.as_CFTypeRef(), retained_next.as_CFTypeRef()) } != 0 {
                    member = Some(child.clone());
                    break;
                }
            }
            current = member.ok_or(EngineError::ElementChanged)?;
            parent_id = Some(expected.id.as_str());
        }
        Ok(())
    }
