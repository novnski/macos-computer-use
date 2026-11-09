impl LocalEngine {
    fn attach_distractions(&self, control: &RequestControl, observation: &mut Observation) {
        let session_id = control.session_id();
        let current = native::on_screen_window_ids();
        let baseline = self
            .distractions
            .baseline(session_id, observation.app.pid, &current);
        let flagged = self.distractions.flagged(session_id);
        let (mut found, ids) =
            native::foreign_window_distractions(observation.app.pid, &baseline, &flagged, control);
        found.extend(distractions::in_app_window_lookalikes(
            observation,
            &baseline,
        ));
        found.extend(distractions::in_content_overlay_lookalikes(observation));
        self.distractions.flag(session_id, ids);
        observation.distractions = found;
    }
}
