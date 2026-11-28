#[cfg(target_os = "macos")]
#[derive(PartialEq, Eq)]
struct BatchResizeAncestor {
    id: String,
    role: Option<String>,
    subrole: Option<String>,
    identifier: Option<String>,
    title: Option<String>,
}

#[cfg(target_os = "macos")]
fn batch_resize_path(
    elements: &[ObservedElement],
    target: &ObservedElement,
) -> Option<Vec<BatchResizeAncestor>> {
    let mut path = Vec::new();
    let mut row = target;
    // A cyclic or missing ancestor chain is never used for refreshed authority.
    for _ in 0..=elements.len() {
        path.push(BatchResizeAncestor {
            id: row.id.clone(), role: row.role.clone(), subrole: row.subrole.clone(),
            identifier: row.identifier.clone(), title: row.title.clone(),
        });
        if row.role.as_deref() == Some("AXWindow") { return Some(path); }
        let parent = row.parent_id.as_deref()?;
        let mut matches = elements.iter().filter(|item| item.id == parent);
        row = matches.next()?;
        if matches.next().is_some() { return None; }
    }
    None
}

#[cfg(target_os = "macos")]
fn batch_resize_frame_same(a: Option<ElementFrame>, b: Option<ElementFrame>) -> bool {
    let (Some(a), Some(b)) = (a, b) else { return false; };
    [a.x, a.y, a.width, a.height, b.x, b.y, b.width, b.height].iter().all(|v| v.is_finite())
        && (a.x - b.x).abs() <= 1.0 && (a.y - b.y).abs() <= 1.0
        && (a.width - b.width).abs() <= 1.0 && (a.height - b.height).abs() <= 1.0
}

#[cfg(target_os = "macos")]
fn batch_resize_unique<'a>(
    elements: &'a [ObservedElement],
    original: &ObservedElement,
) -> Option<&'a ObservedElement> {
    let mut matches = elements.iter().filter(|row| row.id == original.id && row.identity_hash == original.identity_hash);
    let row = matches.next()?;
    matches.next().is_none().then_some(row)
}

#[cfg(target_os = "macos")]
fn batch_resize_candidate_refusal(
    initial: &StoredObservation,
    stored: &StoredObservation,
    original: &ObservedElement,
    observation: &Observation,
) -> Option<&'static str> {
    let Some(old) = batch_resize_unique(&stored.elements, original) else { return Some("source_target_not_unique"); };
    let Some(now) = batch_resize_unique(&observation.elements, original) else { return Some("target_absent_from_read"); };
    let same_identity_fields = |row: &ObservedElement| {
        row.role == original.role && row.subrole == original.subrole && row.identifier == original.identifier
            && row.title == original.title && row.description == original.description && row.text == original.text
    };
    if initial.elements.iter().filter(|row| same_identity_fields(row)).count() != 1
        || observation.elements.iter().filter(|row| same_identity_fields(row)).count() != 1
    { return Some("identity_not_unique"); }
    if observation.app.pid != stored.app.pid || observation.app.name != stored.app.name
        || observation.app.bundle_id != stored.app.bundle_id
    { return Some("app_changed"); }
    if old.role != now.role || old.subrole != now.subrole || old.identifier != now.identifier || old.title != now.title
        || old.description != now.description || old.text != now.text || old.secure != now.secure
        || old.settable != now.settable || old.value != now.value
        || old.value_fingerprint != now.value_fingerprint || old.selected_text_range != now.selected_text_range
        || old.enabled != now.enabled
    { return Some("target_changed"); }
    if old.actions != now.actions { return Some("actions_changed"); }
    let (Some(start), Some(before), Some(after)) = (original.frame, old.frame, now.frame) else { return Some("frame_missing"); };
    if ![start.x, start.y, start.width, start.height, before.x, before.y, before.width, before.height,
         after.x, after.y, after.width, after.height].iter().all(|v| v.is_finite())
        || start.width < 1.0 || start.height < 1.0 || before.width < 1.0 || before.height < 1.0
        || after.width < 1.0 || after.height < 1.0
    { return Some("frame_invalid"); }
    if (start.x - after.x).abs() > 1.0 || (start.y - after.y).abs() > 1.0
        || (before.x - after.x).abs() > 1.0 || (before.y - after.y).abs() > 1.0
    { return Some("target_moved"); }
    if (before.width - after.width).abs() <= 1.0 && (before.height - after.height).abs() <= 1.0 { return Some("size_unchanged"); }
    let Some(start_path) = batch_resize_path(&initial.elements, original) else { return Some("path_unavailable"); };
    let Some(old_path) = batch_resize_path(&stored.elements, old) else { return Some("path_unavailable"); };
    let Some(now_path) = batch_resize_path(&observation.elements, now) else { return Some("path_unavailable"); };
    if start_path != old_path || old_path != now_path { return Some("path_changed"); }
    let Some(root) = start_path.last().map(|row| &row.id) else { return Some("path_unavailable"); };
    let frame = |elements: &[ObservedElement]| elements.iter().find(|row| &row.id == root).and_then(|row| row.frame);
    if !batch_resize_frame_same(frame(&initial.elements), frame(&observation.elements))
        || !batch_resize_frame_same(frame(&stored.elements), frame(&observation.elements))
    { return Some("window_frame_changed"); }
    if stored.windows.is_empty() || stored.windows.len() != observation.windows.len() { return Some("window_count_changed"); }
    let same_windows = stored.windows.iter().zip(&observation.windows).all(|(prior, current)| {
        prior.window_id == current.window_id && prior.title == current.title
            && prior.on_screen == current.on_screen && batch_window_same(prior.bounds, current.bounds)
    });
    (!same_windows).then_some("window_changed")
}

#[cfg(target_os = "macos")]
impl LocalEngine {
    /// Refresh only a changed, direct element-click target, using exactly this private batch
    /// source. A public look or session birth can never substitute for a retired source.
    fn batch_maybe_refresh_target(
        &self,
        initial: &StoredObservation,
        stored: StoredObservation,
        authority: &mut String,
        selector: Option<&ObservedElement>,
        step: &serde_json::Value,
        control: &RequestControl,
    ) -> Result<StoredObservation, EngineError> {
        if step["type"] != "click" || step.get("textId").is_some() || step.get("markId").is_some() {
            return Ok(stored);
        }
        let Some(original) = selector else { return Ok(stored); };
        let id = step["elementId"].as_str().ok_or(EngineError::ElementNotObserved)?;

        // Sample before checking or reading the source. A subsequent unknown action must not
        // be blessed by a later generation, even if it races the replacement's store lock.
        let generation = self.structured.generation();
        let source = RefreshSource { id: authority.clone(), expected: stored };
        if source.expected.authority_kind != ObservationAuthorityKind::Observation {
            return Err(EngineError::StaleObservation);
        }
        control.check_before_dispatch()?;
        {
            let mut store = self.observation_store();
            self.check_refresh_source_locked(&source, &mut store, control)?;
        }
        self.check_refresh_source(&source, control)?;
        self.interventions.validate(&initial.intervention)?;
        control.check_before_dispatch()?;
        // Only two bounded AX geometry attributes; this never grants authority. The action
        // still runs the native exact identity/value/frame checks and consumes once.
        if !native::batch_target_needs_refresh(&source.expected, id)? {
            return Ok(source.expected);
        }

        let options = source.expected.options.clone().passive_only();
        let ttl = self.observation_store().ttl;
        let prior = Arc::new(source.expected.elements.clone());
        let cap = Instant::now() + Duration::from_millis(1_300);
        let deadline = control.deadline.map_or(cap, |deadline| deadline.min(cap));
        let wait = SuccessorWait {
            control,
            app: &source.expected.app,
            intervention: &source.expected.intervention,
            lease: None,
        };
        let read = self.bounded_successor_read(&options, ttl, deadline, &prior, &wait)
            .map_err(|error| self.target_checkpoint(control, &source.expected.app, &source.expected.intervention).err().unwrap_or(error))?;
        let (mut observation, complete) = match read {
            PassiveSuccessorRead::Completed(value) => (*value)?,
            PassiveSuccessorRead::Deadline | PassiveSuccessorRead::Unavailable => {
                return Err(saved_workflow::fail("successor_read_incomplete", "Could not safely refresh the resized target; nothing was sent"));
            }
        };
        control.check_before_dispatch()?;
        self.check_refresh_source(&source, control)?;
        self.interventions.validate(&initial.intervention)?;
        let refusal = if !complete {
            Some("read_incomplete")
        } else if observation.truncated || observation.truncated_by_time {
            Some("read_truncated")
        } else if observation.app_unresponsive.is_some() {
            Some("app_unresponsive")
        } else {
            batch_resize_candidate_refusal(initial, &source.expected, original, &observation)
        };
        if let Some(reason) = refusal {
            // A fixed code only, never app content, so a refused refresh can be explained.
            self.telemetry
                .event(mcu_telemetry::Level::Debug, "batch_resize_refused", None)
                .label("reason", mcu_telemetry::SafeLabel::from_static(reason))
                .emit();
            return Err(EngineError::ElementChanged);
        }
        // The read is hidden and cannot acknowledge intervention or publish a look.
        observation.intervention = source.expected.intervention.clone();
        let next_id = observation.observation_id.clone();
        let refreshed = {
            let mut store = self.observation_store();
            // Same store lock as replacement: a competing consume/read/session cleanup wins
            // before this point or sees only the replacement; no stale clone can resurrect.
            self.check_refresh_source_locked(&source, &mut store, control)?;
            store.insert(next_id.clone(), &observation, options, control.session_id(), generation);
            if let Err(error) = store.mark_batch_resize_window_check(&next_id, control.session_id()) {
                store.retire(&next_id);
                return Err(error);
            }
            match store.get_for_pixel(&next_id, control.session_id()) {
                Ok(value) => value,
                Err(error) => { store.retire(&next_id); return Err(error); }
            }
        };
        let recheck = self.target_checkpoint(control, &source.expected.app, &source.expected.intervention)
            .and_then(|_| self.interventions.validate(&initial.intervention))
            .and_then(|_| self.structured.require_explicit_observation(control.session_id(), refreshed.app.pid, refreshed.freshness_generation));
        if let Err(error) = recheck {
            self.observation_store().retire(&next_id);
            return Err(error);
        }
        *authority = next_id;
        Ok(refreshed)
    }
}
