fn perception_observation_roots(
    root: &AXUIElement,
    options: &ObserveOptions,
    budget: &mut NativeAxReadBudget,
) -> Result<Vec<AXUIElement>, EngineError> {
    let mut roots = budget
        .read_structural(root, true, || root.windows())
        .map(|windows| {
            windows
                .iter()
                .map(|window| window.clone())
                .collect::<Vec<_>>()
        })
        .unwrap_or_default();
    if roots.is_empty() {
        if let Some(window) = budget
            .read_structural(root, true, || root.focused_window())
            .or_else(|| budget.read_structural(root, true, || root.main_window()))
        {
            roots.push(window);
        } else if let Some(children) = budget.read_structural(root, true, || root.children()) {
            for child in children.iter() {
                let role = budget
                    .read_structural(&child, false, || child.role())
                    .map(|role| role.to_string());
                if role.as_deref() != Some("AXMenuBar") {
                    roots.push(child.clone());
                }
                if budget.exhausted() {
                    break;
                }
            }
        }
    }
    if let Some(id) = options.window_id {
        // Exact owning AX window ID; never select the nearest frame or another app's window.
        let index = roots
            .iter()
            .position(|window| topology_window_id(window) == Some(id))
            .ok_or(EngineError::WindowNotFound)?;
        let window = roots.remove(index);
        roots.insert(0, window);
    }
    if options.include_menu_bar {
        let attribute =
            AXAttribute::<CFType>::new(&CFString::from_static_string(kAXMenuBarAttribute));
        if let Some(menu) = budget
            .read(root, || root.attribute(&attribute))
            .and_then(|value| value.downcast::<AXUIElement>())
        {
            roots.push(menu);
        }
    }
    Ok(roots)
}
