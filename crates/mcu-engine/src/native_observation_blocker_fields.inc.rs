    // Blocker scans read what the classifier needs: a window's or sheet's default and cancel
    // buttons (titles only) and which process draws each element (a remote view).
    fn observation_blocker_fields(
        traversal: &mut Traversal<'_>,
        element: &AXUIElement,
        role: Option<&str>,
        modal_read: bool,
    ) -> (Option<String>, Option<String>, Option<crate::RemoteOwner>) {
        if !traversal.options.include_blockers {
            return (None, None, None);
        }
        let (default_button, cancel_button) = if modal_read || role == Some("AXSheet") {
            let mut button = |name: &str| {
                let attribute = AXAttribute::<CFType>::new(&CFString::new(name));
                traversal
                    .budget
                    .read(element, || element.attribute(&attribute))
                    .and_then(|value| value.downcast::<AXUIElement>())
                    .and_then(|button| traversal.budget.read(&button, || button.title()))
                    .map(|title| title.to_string().chars().take(80).collect::<String>())
            };
            (button("AXDefaultButton"), button("AXCancelButton"))
        } else {
            (None, None)
        };
        let mut owner = 0;
        // SAFETY: a retained AXUIElement and a valid writable pid; this reads no remote state.
        let remote_owner = (unsafe {
            accessibility_sys::AXUIElementGetPid(element.as_concrete_TypeRef(), &raw mut owner)
        } == 0
            && owner > 0
            && owner != traversal.pid)
            .then_some(crate::RemoteOwner {
                pid: owner,
                bundle_id: None,
            });
        (default_button, cancel_button, remote_owner)
    }
