impl LocalEngine {
    fn guarded_blockers(
        &self,
        options: BlockerOptions,
        control: &RequestControl,
    ) -> Result<BlockerSnapshot, EngineError> {
        self.operator
            .require_allowed(control.session_id(), None)?;
        let target = options
            .target
            .as_ref()
            .map(native::resolve_blocker_target)
            .transpose()?;
        if let Some(app) = &target {
            self.require_operator(control, app)?;
        }
        let ttl = { self.observation_store().ttl };
        let mut snapshot = native::blocker_snapshot(
            target,
            options.limit,
            options.max_depth,
            Uuid::new_v4().to_string(),
            ttl,
            Some(control),
        )?;
        // Possible distractions (system lookalikes) are reported with the target's blockers, as
        // macos_observe reports them.
        if let Some(observation) = snapshot.observation.as_mut() {
            self.attach_distractions(control.session_id(), observation);
        }
        Ok(snapshot)
    }
}
