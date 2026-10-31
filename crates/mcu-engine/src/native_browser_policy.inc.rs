pub(super) fn browser_blocked_sites() -> Result<Vec<String>, EngineError> {
    Ok(policy_snapshot()?.blocked_sites.clone())
}
