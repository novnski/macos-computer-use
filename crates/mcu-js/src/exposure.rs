//! Which explicit observations a cell exposed, for publication authority.

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ExplicitObservation {
    pub observation_id: String,
    pub app_pid: i32,
    pub exposure: ObservationExposure,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ObservationExposure {
    ScriptAccepted,
    OutputItem(usize),
    OutputPair(usize, usize),
    /// Emitted, but output shaping removed its witness. Still a candidate, so the server
    /// revokes it instead of letting it become script-held authority.
    Dropped,
}
