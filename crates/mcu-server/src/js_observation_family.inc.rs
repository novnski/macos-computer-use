// Generation-scoped JS admission groups both IDs from a paired capture. Engine authority
// remains the owner-checked, atomic one-use source of truth for the actual input dispatch.
#[derive(Default)]
pub(super) struct ObservationLedger {
    generation: u64,
    entries: VecDeque<LedgerEntry>,
    issued: VecDeque<IssuedAuthority>,
}

struct LedgerEntry {
    id: String,
    family: String,
    cell: u64,
    // Other cells may use this ID only after its own cell was accepted.
    accepted: bool,
}

// Everything the engine gave a cell, kept across generations until that cell is finished.
// The engine holds at most 64 live observations, so an evicted row here is already dead.
const MAX_ISSUED: usize = 512;
struct IssuedAuthority {
    cell: u64,
    id: String,
    system: bool,
}

/// IDs a response hands to a cell, so that a late reply is still tracked for cleanup.
fn issued_ids(response: &EngineResponse) -> (Vec<String>, Option<String>) {
    fn from_value(data: &Value, ids: &mut Vec<String>) {
        for id in [&data["observationId"], &data["screenshot"]["captureId"]] {
            if let Some(id) = id.as_str() {
                ids.push(id.to_owned());
            }
        }
        from_value_children(data, ids);
    }
    fn from_value_children(data: &Value, ids: &mut Vec<String>) {
        for child in [&data["capture"], &data["finalCapture"]] {
            if child.is_object() {
                from_value(child, ids);
            }
        }
        for step in data["steps"].as_array().into_iter().flatten() {
            from_value(step, ids);
        }
    }
    let mut ids = Vec::new();
    match response {
        EngineResponse::SystemRead(snapshot) => return (ids, snapshot.observation_id.clone()),
        EngineResponse::Observe(observation) => ids.push(observation.observation_id.clone()),
        EngineResponse::Perception(perception) => {
            ids.push(perception.observation.observation_id.clone());
            ids.extend(perception.screenshot.as_ref().map(|image| image.capture_id.clone()));
        }
        EngineResponse::ActionContract(data) | EngineResponse::NativeBatch(data) => {
            from_value(data, &mut ids);
        }
        EngineResponse::Drag(result)
        | EngineResponse::Press(result)
        | EngineResponse::MovePointer(result)
        | EngineResponse::Scroll(result)
        | EngineResponse::MenuInvoke(result)
        | EngineResponse::Click(result)
        | EngineResponse::SetValue(result)
        | EngineResponse::SelectText(result)
        | EngineResponse::InsertText(result)
        | EngineResponse::AxAction(result)
        | EngineResponse::PressKey(result)
        | EngineResponse::TypeText(result)
        | EngineResponse::SecondaryAction(result)
        | EngineResponse::ScrollTo(result)
        | EngineResponse::ContextMenu(result)
        | EngineResponse::ObservationMenu(result)
        | EngineResponse::CompatibilityAction(result) => {
            ids.extend(result.observation_id.clone());
        }
        EngineResponse::CompatibilityWait(wait) => {
            ids.extend(wait.observation.as_ref().map(|observation| observation.observation_id.clone()));
        }
        _ => {}
    }
    (ids, None)
}

impl NativeJsBridge {
    pub(super) fn reset_observations(&self, generation: u64) {
        let mut ledger = self.observations.lock().expect("JS observations");
        if generation > ledger.generation {
            ledger.generation = generation;
            ledger.entries.clear();
        }
    }

    fn enroll_issued(ledger: &mut ObservationLedger, cell: u64, id: String, system: bool) {
        if ledger.issued.iter().any(|issued| issued.id == id) {
            return;
        }
        if ledger.issued.len() >= MAX_ISSUED {
            ledger.issued.pop_front();
        }
        ledger.issued.push_back(IssuedAuthority { cell, id, system });
    }

    pub(super) fn enroll_response(&self, response: &EngineResponse, control: &JsCallContext) {
        let (observations, system) = issued_ids(response);
        let mut ledger = self.observations.lock().expect("JS observations");
        for id in observations {
            Self::enroll_issued(&mut ledger, control.cell_id, id, false);
        }
        if let Some(id) = system {
            Self::enroll_issued(&mut ledger, control.cell_id, id, true);
        }
    }

    pub(super) fn remember_observation(&self, id: &str, control: &JsCallContext) {
        self.remember_observation_pair(id, None, control);
    }

    pub(super) fn remember_observation_pair(&self, observation: &str, capture: Option<&str>, control: &JsCallContext) {
        let capture = capture.filter(|id| *id != observation);
        let needed = 1 + usize::from(capture.is_some());
        let mut ledger = self.observations.lock().expect("JS observations");
        // Track first: a cell cancelled while its read returned still owes this cleanup.
        for id in std::iter::once(observation).chain(capture) {
            Self::enroll_issued(&mut ledger, control.cell_id, id.to_owned(), false);
        }
        if control.check().is_err() || control.generation < ledger.generation { return; }
        if control.generation > ledger.generation {
            ledger.generation = control.generation;
            ledger.entries.clear();
        }
        let replaced_families: Vec<String> = ledger.entries.iter()
            .filter(|entry| entry.id == observation || capture.is_some_and(|capture| entry.id == capture))
            .map(|entry| entry.family.clone())
            .collect();
        ledger.entries.retain(|entry| !replaced_families.contains(&entry.family));
        while ledger.entries.len() + needed > 64 {
            let Some(oldest) = ledger.entries.pop_front() else { break; };
            ledger.entries.retain(|entry| entry.family != oldest.family);
        }
        let cell = control.cell_id;
        for id in std::iter::once(observation).chain(capture) {
            ledger.entries.push_back(LedgerEntry {
                id: id.into(), family: observation.into(), cell, accepted: false,
            });
        }
    }

    /// The facade already requires a fresh observation after a local action attempt. Retire
    /// every local alias atomically; the engine independently validates/consumes its family.
    /// A cell may spend its own IDs or IDs from accepted cells, so a script cannot use a global
    /// left by a failed cell, even while that cell's cleanup is still running.
    pub(super) fn take_observation(&self, id: &str, control: &JsCallContext) -> Result<(), JsError> {
        let mut ledger = self.observations.lock().expect("JS observations");
        control.check()?;
        if control.generation != ledger.generation {
            return Err(JsError::new("stale_observation", "observe in this JavaScript session before acting"));
        }
        let family = ledger.entries.iter()
            .find(|entry| entry.id == id && (entry.accepted || entry.cell == control.cell_id))
            .map(|entry| entry.family.clone())
            .ok_or_else(|| JsError::new("stale_observation", "observe in this JavaScript session before acting; the ref is expired, foreign or already used"))?;
        ledger.entries.retain(|entry| entry.family != family);
        Ok(())
    }

    /// A failed, cancelled or reset cell keeps nothing. Returns (observations, system IDs).
    pub(super) fn finish_failed_cell(&self, cell: u64) -> (Vec<String>, Vec<String>) {
        let mut ledger = self.observations.lock().expect("JS observations");
        ledger.entries.retain(|entry| entry.cell != cell);
        let mut observations = Vec::new();
        let mut system = Vec::new();
        ledger.issued.retain(|issued| {
            if issued.cell != cell {
                return true;
            }
            if issued.system { system.push(issued.id.clone()); } else { observations.push(issued.id.clone()); }
            false
        });
        (observations, system)
    }

    /// A successful cell's IDs stay usable, except candidates, which wait for their commit.
    pub(super) fn finish_accepted_cell(&self, cell: u64, candidates: &[String]) {
        let mut ledger = self.observations.lock().expect("JS observations");
        for entry in ledger.entries.iter_mut().filter(|entry| entry.cell == cell) {
            entry.accepted = !candidates.contains(&entry.family);
        }
        ledger.issued.retain(|issued| issued.cell != cell);
    }

    pub(super) fn accept_candidate(&self, observation: &str) {
        let mut ledger = self.observations.lock().expect("JS observations");
        for entry in ledger.entries.iter_mut().filter(|entry| entry.family == observation) {
            entry.accepted = true;
        }
    }

    pub(super) fn drop_candidate(&self, observation: &str) {
        let mut ledger = self.observations.lock().expect("JS observations");
        ledger.entries.retain(|entry| entry.family != observation);
    }
}

/// Identify only the still-published pair. Intermediate batch captures have no live authority.
pub(super) fn result_observation_pair(data: &Value) -> Option<(String, Option<String>)> {
    if data["requiresObservation"] == true { return None; }
    let observation = data["observation"]["observationId"].as_str()
        .or_else(|| data["observationId"].as_str())?;
    let capture = data["screenshot"]["captureId"].as_str()
        .or_else(|| {
            let final_capture = &data["finalCapture"];
            (data["requiresObservation"] == false && final_capture["observationId"].as_str() == Some(observation))
                .then(|| final_capture["screenshot"]["captureId"].as_str()).flatten()
        })
        .or_else(|| data["steps"].as_array().and_then(|steps| steps.iter().rev().find_map(|step| {
            let capture = &step["capture"];
            (data["requiresObservation"] == false && step["observationValid"] == true
                && capture["observationId"].as_str() == Some(observation))
                .then(|| capture["screenshot"]["captureId"].as_str()).flatten()
        })));
    Some((observation.into(), capture.map(str::to_owned)))
}

pub(super) fn has_result_images(data: &Value) -> bool {
    data["screenshot"]["imageHandle"].is_string()
        || data["steps"].as_array().is_some_and(|steps| steps.iter().any(has_result_images))
        || data.get("capture").is_some_and(has_result_images)
        || data.get("finalCapture").is_some_and(has_result_images)
}

pub(super) fn image_error_after_dispatch(mut error: JsError, data: &Value, attempted: bool) -> JsError {
    if attempted {
        // Match request_controlled's raw action classification; a batch or missing result is
        // unknown. Do not replace the underlying output_limit/other error.
        let delivery = match data["dispatched"].as_bool() {
            Some(true) => "delivered_unverified",
            Some(false) => "not_delivered",
            None => "unknown",
        };
        let mut details = error.details.take().filter(Value::is_object).unwrap_or_else(|| json!({}));
        details["delivery"] = json!(delivery);
        details["dispatched"] = data["dispatched"].clone();
        details["replay"] = json!(false);
        details["requiresObservation"] = json!(true);
        details["imageOutputFailed"] = json!(true);
        if let Some(effect) = data.get("effect") { details["effect"] = effect.clone(); }
        error.message = format!("{}; delivery={delivery}; requiresObservation=true; replay=false; observe before deciding what to do", error.message);
        error.details = Some(details);
    }
    error
}
