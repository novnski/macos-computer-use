// Numeric AXSlider values are a single authorized intent. Each physical AX dispatch is
// checkpointed; an unconfirmed dispatch is never retried or silently converted to a step.
struct SliderTimeoutRestore(AXUIElement);

impl Drop for SliderTimeoutRestore {
    fn drop(&mut self) {
        // Match the ordinary set-value timeout; do not leave this retained AX object with the
        // shorter polling timeout after success, refusal, cancellation, or an unknown outcome.
        let _ = self.0.set_messaging_timeout(3.0);
    }
}

fn slider_identity<C, K>(
    state: &StoredObservation,
    target: &ValidatedTarget,
    element_id: &str,
    expected_value: f64,
    dispatch: &mut PreciseDispatch<C, K>,
) -> Result<(), EngineError>
where
    C: FnOnce() -> Result<(), EngineError>,
    K: FnMut() -> Result<(), EngineError>,
{
    dispatch.check()?;
    // Own steps legitimately change AXValue. Revalidate the full original target/ancestor
    // identity against the latest confirmed numeric value, not the stale pre-step value.
    let mut expected = StoredObservation::clone(state);
    let row = expected.elements.iter_mut().find(|row| row.id == element_id)
        .ok_or(EngineError::ElementNotObserved)?;
    row.value = Some(expected_value.to_string());
    row.value_fingerprint = None; // A numeric AXValue is a CFNumber, not a CFString.
    let live = validated_target(&expected, element_id).map_err(|error| {
        if dispatch.dispatched {
            ax_primitive_error(error.code(), error.to_string(), true)
        } else {
            error
        }
    })?;
    if !same_ax_element(&target.element, &live.element) {
        return Err(if dispatch.dispatched {
            ax_primitive_error("element_changed", "The slider changed after an action; observe before continuing.", true)
        } else {
            EngineError::ElementChanged
        });
    }
    dispatch.check()
}

fn slider_wait_value<C, K>(
    target: &ValidatedTarget,
    initial: f64,
    goal: f64,
    tolerance: f64,
    dispatch: &mut PreciseDispatch<C, K>,
) -> Result<Option<f64>, EngineError>
where
    C: FnOnce() -> Result<(), EngineError>,
    K: FnMut() -> Result<(), EngineError>,
{
    let deadline = Instant::now() + Duration::from_millis(300);
    let mut last = Some(initial);
    loop {
        dispatch.check()?;
        if Instant::now() >= deadline {
            return Ok(last);
        }
        let value = ax_number_value(&target.element).filter(|value| value.is_finite());
        if value.is_some_and(|value| (value - initial).abs() > 0.000_001 || (value - goal).abs() <= tolerance)
            || Instant::now() >= deadline
        {
            return Ok(value);
        }
        last = value;
        std::thread::sleep(Duration::from_millis(20).min(deadline.saturating_duration_since(Instant::now())));
    }
}

fn slider_unconfirmed(message: &str) -> EngineError {
    ax_primitive_error("value_not_confirmed", format!("{message} The value may still change; observe before deciding and never replay automatically."), true)
}

fn set_slider_value<C, K>(
    state: &StoredObservation,
    target: ValidatedTarget,
    element_id: &str,
    text: &str,
    started: Instant,
    consume: C,
    checkpoint: K,
) -> Result<ActionResult, EngineError>
where
    C: FnOnce() -> Result<(), EngineError>,
    K: FnMut() -> Result<(), EngineError>,
{
    let mut dispatch = PreciseDispatch { consume: Some(consume), checkpoint, dispatched: false };
    dispatch.check()?;
    target.element.set_messaging_timeout(0.1)
        .map_err(|error| EngineError::ActionPreparation(error.to_string()))?;
    let _timeout = SliderTimeoutRestore(target.element.clone());
    let observed = ax_number_value(&target.element).filter(|value| value.is_finite());
    let lower = ax_named_number(&target.element, kAXMinValueAttribute).filter(|value| value.is_finite());
    let upper = ax_named_number(&target.element, kAXMaxValueAttribute).filter(|value| value.is_finite());
    let goal = text.trim().parse::<f64>().ok().filter(|value| value.is_finite())
        .ok_or_else(|| {
            let range = match (lower, upper) {
                (Some(minimum), Some(maximum)) => format!(" ({minimum} to {maximum})"),
                _ => String::new(),
            };
            let before = observed.map_or_else(|| "unavailable".to_owned(), |value| value.to_string());
            EngineError::InvalidInput(format!("A slider takes a number{range}; its current value is {before}. Nothing was sent."))
        })?;
    let before = observed.ok_or_else(|| ax_primitive_error("slider_value_unavailable", "The slider's current numeric value is unavailable. Nothing was sent.", false))?;
    let minimum = lower.ok_or_else(|| ax_primitive_error("slider_range_unavailable", "The slider's minimum is unavailable. Nothing was sent.", false))?;
    let maximum = upper.ok_or_else(|| ax_primitive_error("slider_range_unavailable", "The slider's maximum is unavailable. Nothing was sent.", false))?;
    if maximum < minimum || !(maximum - minimum).is_finite() {
        return Err(ax_primitive_error("slider_range_unavailable", "The slider reported an invalid numeric range. Nothing was sent.", false));
    }
    if before < minimum || before > maximum {
        return Err(ax_primitive_error("slider_range_unavailable", "The slider current value lies outside its reported range. Nothing was sent.", false));
    }
    if goal < minimum || goal > maximum {
        return Err(EngineError::InvalidInput(format!("The slider value must be between {minimum} and {maximum}; its current value is {before}. Nothing was sent.")));
    }
    let tolerance = ((maximum - minimum) * 0.0001).max(0.000_001);
    let settable = target.element.is_settable(&AXAttribute::value())
        .map_err(|error| EngineError::AccessibilityRead(error.to_string()))?;

    if settable {
        slider_identity(state, &target, element_id, before, &mut dispatch)?;
        dispatch.before()?;
        target.element.set_attribute(&AXAttribute::value(), CFNumber::from(goal).into_CFType())
            .map_err(|_| slider_unconfirmed("The numeric Accessibility assignment was not confirmed."))?;
        let current = slider_wait_value(&target, before, goal, tolerance, &mut dispatch)?
            .ok_or_else(|| slider_unconfirmed("The numeric Accessibility value could not be read back."))?;
        if current < minimum || current > maximum {
            return Err(slider_unconfirmed("The slider readback is outside its reported range."));
        }
        let wrong_direction = (goal - before).abs() > tolerance && (current - before) * (goal - before) < 0.0;
        if (current - goal).abs() > tolerance
            && ((current - before).abs() <= 0.000_001 || wrong_direction || (goal - before).abs() <= tolerance)
        {
            return Err(slider_unconfirmed("The slider did not confirm a compatible changed or requested value within 0.3 seconds."));
        }
        let mut result = action_result(target.app, element_id, "AXSetValue", started);
        result.slider = Some(serde_json::json!({"route":"value","requested":goal,"value":current,"steps":0}));
        return Ok(result);
    }

    let actions = target.element.action_names()
        .map_err(|error| EngineError::AccessibilityRead(error.to_string()))?;
    let has = |name: &str| actions.iter().any(|action| action.to_string() == name);
    if !has("AXIncrement") || !has("AXDecrement") {
        return Err(ax_primitive_error("value_not_settable", "The slider is not settable and does not support both increment and decrement. Nothing was sent; drag its knob instead.", false));
    }
    let up = goal > before;
    let mut previous = before;
    let mut current = before;
    let mut steps = 0u16;
    while steps < 200 && (if up { current < goal - tolerance } else { current > goal + tolerance }) {
        slider_identity(state, &target, element_id, current, &mut dispatch)?;
        dispatch.before()?;
        let action = if up { "AXIncrement" } else { "AXDecrement" };
        target.element.perform_action(&CFString::from_static_string(action))
            .map_err(|_| slider_unconfirmed("A slider step was not confirmed."))?;
        steps += 1;
        let next = slider_wait_value(&target, current, goal, tolerance, &mut dispatch)?
            .ok_or_else(|| slider_unconfirmed("The slider value could not be read after a step."))?;
        if next < minimum || next > maximum || (next - current).abs() <= 0.000_001 || (up && next < current) || (!up && next > current) {
            return Err(slider_unconfirmed("A slider step did not move in the requested direction."));
        }
        previous = current;
        current = next;
    }
    let crossed = if up { current > goal + tolerance } else { current < goal - tolerance };
    if crossed && (previous - goal).abs() < (current - goal).abs() {
        if steps >= 200 {
            return Err(slider_unconfirmed("The slider reached the 200-step limit before selecting the closer value."));
        }
        slider_identity(state, &target, element_id, current, &mut dispatch)?;
        dispatch.before()?;
        let action = if up { "AXDecrement" } else { "AXIncrement" };
        target.element.perform_action(&CFString::from_static_string(action))
            .map_err(|_| slider_unconfirmed("The corrective slider step was not confirmed."))?;
        steps += 1;
        let next = slider_wait_value(&target, current, goal, tolerance, &mut dispatch)?
            .ok_or_else(|| slider_unconfirmed("The corrective slider value could not be read."))?;
        if next < minimum || next > maximum || (next - previous).abs() > tolerance || (next - current).abs() <= 0.000_001 || (up && next > current) || (!up && next < current) {
            return Err(slider_unconfirmed("The corrective slider step did not move toward the closer value."));
        }
        current = next;
    }
    let mut result = action_result(target.app, element_id, "AXSetValue", started);
    result.dispatched = dispatch.dispatched;
    result.requires_observation = dispatch.dispatched;
    result.slider = Some(serde_json::json!({"route":"increment","requested":goal,"value":current,"steps":steps}));
    Ok(result)
}
