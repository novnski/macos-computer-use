use crate::{EngineError, StoredObservation};
use serde::Deserialize;

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct Expectation {
    pub element_id: Option<String>,
    pub value: Option<String>,
    pub title: Option<String>,
    pub state: Option<String>,
    pub exact: Option<bool>,
    pub window: Option<WindowExpectation>,
    pub wait: Option<serde_json::Value>,
    #[serde(default)]
    pub timeout_ms: f64,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct WindowExpectation {
    pub title: Option<String>,
    #[serde(rename = "type")]
    pub kind: Option<String>,
    pub exact: Option<bool>,
}

impl Expectation {
    pub(crate) fn parse(
        raw: serde_json::Value,
        stored: &StoredObservation,
    ) -> Result<Self, EngineError> {
        let invalid = || {
            EngineError::InvalidExpectation("use exactly one elementId, window or wait form".into())
        };
        let value: Self = serde_json::from_value(raw).map_err(|_| invalid())?;
        if usize::from(value.element_id.is_some())
            + usize::from(value.window.is_some())
            + usize::from(value.wait.is_some())
            != 1
            || !value.timeout_ms.is_finite()
            || !(0.0..=10_000.0).contains(&value.timeout_ms)
        {
            return Err(invalid());
        }
        if let Some(id) = &value.element_id {
            let element = stored
                .elements
                .iter()
                .find(|element| &element.id == id)
                .ok_or_else(invalid)?;
            if (value.value.is_none() && value.title.is_none() && value.state.is_none())
                || value
                    .state
                    .as_deref()
                    .is_some_and(|state| !matches!(state, "exists" | "gone"))
                || (value.state.as_deref() == Some("gone")
                    && (value.value.is_some() || value.title.is_some()))
                || (value.value.is_some() && element.secure)
            {
                return Err(invalid());
            }
        } else if value.value.is_some() || value.title.is_some() || value.state.is_some() {
            return Err(invalid());
        }
        if value
            .window
            .as_ref()
            .and_then(|window| window.kind.as_deref())
            .is_some_and(|kind| !matches!(kind, "any" | "window" | "sheet" | "dialog"))
        {
            return Err(invalid());
        }
        Ok(value)
    }
}
