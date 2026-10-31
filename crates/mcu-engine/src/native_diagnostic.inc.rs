pub(super) fn diagnostic_raise() -> Result<(), EngineError> {
    // A real scoped AX budget touches a real AX proxy. Its messaging timeout is reset by Drop
    // after the exception boundary returns normally, as are the caller's input/activity guards.
    let root = AXUIElement::application(unsafe { libc::getpid() });
    let mut budget = NativeAxReadBudget::new(Instant::now() + Duration::from_secs(5));
    let _ = budget.read(&root, || root.role());
    super::exception_boundary::raise()
}
