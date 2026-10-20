impl LocalEngine {
    fn attach_distractions(&self, session_id: &str, observation: &mut Observation) {
        let current = native::on_screen_window_ids();
        let baseline = self
            .distractions
            .baseline(session_id, observation.app.pid, &current);
        let flagged = self.distractions.flagged(session_id);
        let (found, ids) =
            native::foreign_window_distractions(observation.app.pid, &baseline, &flagged);
        self.distractions.flag(session_id, ids);
        observation.distractions = found;
    }
}
