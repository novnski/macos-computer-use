impl Output {
    pub fn stage_observation(
        &mut self,
        observation_id: String,
        app_pid: i32,
        script: bool,
        witness: i32,
        second: i32,
    ) {
        if observation_id.is_empty() || observation_id.len() > 256 || app_pid <= 0 {
            return;
        }
        // An emitted look whose witness never reached the output, or names an impossible item,
        // stays a candidate so the server revokes it.
        let exposure = if script {
            ObservationExposure::ScriptAccepted
        } else if let Ok(index) = usize::try_from(witness) {
            if index >= self.items.len() {
                ObservationExposure::Dropped
            } else if let Ok(other) = usize::try_from(second) {
                if other >= self.items.len() || other == index {
                    ObservationExposure::Dropped
                } else {
                    ObservationExposure::OutputPair(index, other)
                }
            } else {
                ObservationExposure::OutputItem(index)
            }
        } else {
            ObservationExposure::Dropped
        };
        let candidate = ExplicitObservation {
            observation_id,
            app_pid,
            exposure,
        };
        if self.observations.contains(&candidate) {
            return;
        }
        let known = self
            .observations
            .iter()
            .any(|item| item.observation_id == candidate.observation_id);
        let unique = self
            .observations
            .iter()
            .map(|item| &item.observation_id)
            .collect::<std::collections::HashSet<_>>()
            .len();
        if self.observations.len() < 128 && (known || unique < 64) {
            self.observations.push(candidate);
        }
    }
}
