use super::{
    ContextMenuMethod, ContextMenuOptions, ScrollToMode, ScrollToOptions, ScrollToStrategy,
    SecondaryActionOptions,
};
fn ax_primitive_error(code: &str, message: impl Into<String>, dispatched: bool) -> EngineError {
    EngineError::Structured {
        code: code.into(),
        message: message.into(),
        details: serde_json::json!({"outcome":if dispatched{"unknown"}else{"none"},"requiresObservation":dispatched}),
    }
}
pub(super) fn secondary_action(
    state: &StoredObservation,
    options: &SecondaryActionOptions,
    consume: impl FnOnce() -> Result<(), EngineError>,
) -> Result<ActionResult, EngineError> {
    let action = &options.action;
    if action.is_empty() || action.len() > 128 || action.chars().any(char::is_control) {
        return Err(EngineError::InvalidInput(
            "action must be a nonempty AX action name of at most 128 bytes".into(),
        ));
    }
    let expected = state
        .elements
        .iter()
        .find(|row| row.id == options.element_id)
        .ok_or(EngineError::ElementNotObserved)?;
    if !expected.actions.contains(action) {
        return Err(EngineError::ActionUnsupported(action.clone()));
    }
    let started = Instant::now();
    let target = validated_target(state, &options.element_id)?;
    if !target
        .element
        .action_names()
        .map_err(|e| EngineError::AccessibilityRead(e.to_string()))?
        .iter()
        .any(|name| name.to_string() == *action)
    {
        return Err(EngineError::ActionUnsupported(action.clone()));
    }
    target
        .element
        .set_messaging_timeout(3.0)
        .map_err(|e| EngineError::ActionPreparation(e.to_string()))?;
    consume()?;
    target
        .element
        .perform_action(&CFString::new(action))
        .map_err(|e| EngineError::AccessibilityActionOutcomeUnknown(e.to_string()))?;
    Ok(action_result(
        target.app,
        &options.element_id,
        action,
        started,
    ))
}
struct PreciseDispatch<C, K> {
    consume: Option<C>,
    checkpoint: K,
    dispatched: bool,
}
impl<C: FnOnce() -> Result<(), EngineError>, K: FnMut() -> Result<(), EngineError>>
    PreciseDispatch<C, K>
{
    fn check(&mut self) -> Result<(), EngineError> {
        (self.checkpoint)().map_err(|error| {
            if self.dispatched {
                ax_primitive_error(error.code(), error.to_string(), true)
            } else {
                error
            }
        })
    }
    fn before(&mut self) -> Result<(), EngineError> {
        self.check()?;
        if let Some(consume) = self.consume.take() {
            consume()?;
            self.dispatched = true;
        }
        self.check()
    }
    fn set(&mut self, axis: &PreciseAxis, value: f64) -> Result<i32, EngineError> {
        let bar = axis.bar.as_ref().ok_or_else(|| {
            ax_primitive_error(
                "scroll_bar_unavailable",
                "The requested scroll bar is unavailable.",
                self.dispatched,
            )
        })?;
        if !axis.settable {
            return Err(ax_primitive_error(
                "scroll_value_not_settable",
                "The requested scroll bar is not settable.",
                self.dispatched,
            ));
        }
        bar.set_messaging_timeout(0.5)
            .map_err(|e| EngineError::ActionPreparation(e.to_string()))?;
        self.before()?;
        bar.set_attribute(
            &AXAttribute::value(),
            CFNumber::from(value.clamp(0.0, 1.0)).into_CFType(),
        )
        .map_err(|e| {
            ax_primitive_error(
                "accessibility_error",
                format!("Setting the scroll bar failed: {e}; observe before another action."),
                true,
            )
        })?;
        Ok(0)
    }
}
fn precise_ax_code(error: &accessibility::Error) -> i32 {
    match error {
        accessibility::Error::Ax(code) => *code,
        _ => -1,
    }
}
fn precise_frame_json(frame: ElementFrame) -> serde_json::Value {
    serde_json::json!({"x":frame.x,"y":frame.y,"width":frame.width,"height":frame.height})
}
