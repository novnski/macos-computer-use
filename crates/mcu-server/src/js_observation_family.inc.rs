// Generation-scoped JS admission groups both IDs from a paired capture. Engine authority
// remains the owner-checked, atomic one-use source of truth for the actual input dispatch.
#[derive(Default)]
pub(super) struct ObservationLedger {
    generation: u64,
    entries: VecDeque<(String, String)>, // (ID, family)
}

impl NativeJsBridge {
    pub(super) fn reset_observations(&self, generation: u64) {
        let mut ledger = self.observations.lock().expect("JS observations");
        if generation > ledger.generation {
            ledger.generation = generation;
            ledger.entries.clear();
        }
    }

    pub(super) fn remember_observation(&self, id: &str, control: &JsCallContext) {
        self.remember_observation_pair(id, None, control);
    }

    pub(super) fn remember_observation_pair(&self, observation: &str, capture: Option<&str>, control: &JsCallContext) {
        let capture = capture.filter(|id| *id != observation);
        let needed = 1 + usize::from(capture.is_some());
        let mut ledger = self.observations.lock().expect("JS observations");
        if control.check().is_err() || control.generation < ledger.generation { return; }
        if control.generation > ledger.generation {
            ledger.generation = control.generation;
            ledger.entries.clear();
        }
        let replaced_families: Vec<String> = ledger.entries.iter()
            .filter(|(id, _)| id.as_str() == observation || capture.is_some_and(|capture| id.as_str() == capture))
            .map(|(_, family)| family.clone())
            .collect();
        ledger.entries.retain(|(_, family)| !replaced_families.contains(family));
        while ledger.entries.len() + needed > 64 {
            let Some((_, family)) = ledger.entries.pop_front() else { break; };
            ledger.entries.retain(|(_, candidate)| candidate != &family);
        }
        ledger.entries.push_back((observation.into(), observation.into()));
        if let Some(capture) = capture {
            ledger.entries.push_back((capture.into(), observation.into()));
        }
    }

    /// The facade already requires a fresh observation after a local action attempt. Retire
    /// every local alias atomically; the engine independently validates/consumes its family.
    pub(super) fn take_observation(&self, id: &str, control: &JsCallContext) -> Result<(), JsError> {
        let mut ledger = self.observations.lock().expect("JS observations");
        control.check()?;
        if control.generation != ledger.generation {
            return Err(JsError::new("stale_observation", "observe in this JavaScript session before acting"));
        }
        let family = ledger.entries.iter().find(|(owned, _)| owned == id).map(|(_, family)| family.clone())
            .ok_or_else(|| JsError::new("stale_observation", "observe in this JavaScript session before acting; the ref is expired, foreign or already used"))?;
        ledger.entries.retain(|(_, candidate)| candidate != &family);
        Ok(())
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
