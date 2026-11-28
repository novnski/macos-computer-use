use crate::{EngineError, EngineRequest, RequestControl};
use serde::{Deserialize, Serialize};
use std::{cell::RefCell, time::Duration};

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CommonActionOptions {
    pub expect: Option<serde_json::Value>,
    pub settle_ms: Option<f64>,
    pub effect: Option<String>,
    #[serde(default)]
    pub include_screenshot: bool,
    #[serde(default)]
    pub require_frontmost: bool,
    #[serde(default)]
    pub foreground_auto: bool,
    pub lease_idle_ms: Option<u64>,
    pub lease_timeout_ms: Option<u64>,
    pub wait_for_input_ms: Option<u64>,
    pub summary: Option<String>,
}

impl CommonActionOptions {
    pub(crate) fn validate(&self) -> Result<(), EngineError> {
        if self
            .settle_ms
            .is_some_and(|value| !value.is_finite() || !(0.0..=5_000.0).contains(&value))
            || self.effect.as_deref().is_some_and(|value| value != "full")
            || self
                .lease_idle_ms
                .is_some_and(|value| !(250..=60_000).contains(&value))
            || self.lease_timeout_ms.is_some_and(|value| value > 30_000)
            || self.wait_for_input_ms.is_some_and(|value| value > 5_000)
            || self
                .summary
                .as_ref()
                .is_some_and(|value| value.chars().count() > 200)
        {
            return Err(EngineError::InvalidInput(
                "invalid shared action option".into(),
            ));
        }
        Ok(())
    }
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ActionContractOptions {
    pub request: Box<EngineRequest>,
    #[serde(default)]
    pub options: CommonActionOptions,
}

pub(crate) type RestoreIntervention = (
    std::sync::Arc<crate::intervention::InterventionMonitor>,
    crate::InterventionStatus,
);

thread_local! {
    static LEASE_WAIT_MS: std::cell::Cell<Option<u64>> = const {std::cell::Cell::new(None)};
    static RESTORE_INTERVENTION: RefCell<Option<RestoreIntervention>> = const {RefCell::new(None)};
    static CURRENT: RefCell<Option<(CommonActionOptions, RequestControl)>> = const { RefCell::new(None) };
}

pub(crate) struct LeaseWaitScope(Option<u64>);
impl LeaseWaitScope {
    pub(crate) fn enter(wait: Option<u64>) -> Self {
        Self(LEASE_WAIT_MS.with(|current| current.replace(wait)))
    }
}
impl Drop for LeaseWaitScope {
    fn drop(&mut self) {
        LEASE_WAIT_MS.with(|current| current.set(self.0));
    }
}
pub(crate) fn acquired_lease_wait() -> Option<u64> {
    LEASE_WAIT_MS.with(std::cell::Cell::get)
}

pub(crate) struct Scope(
    Option<(CommonActionOptions, RequestControl)>,
    Option<RestoreIntervention>,
);

impl Scope {
    pub(crate) fn enter(
        options: CommonActionOptions,
        control: RequestControl,
        intervention: Option<RestoreIntervention>,
    ) -> Self {
        Self(
            CURRENT.with(|current| current.replace(Some((options, control)))),
            RESTORE_INTERVENTION.with(|current| current.replace(intervention)),
        )
    }
}

impl Drop for Scope {
    fn drop(&mut self) {
        RESTORE_INTERVENTION.with(|current| {
            current.replace(self.1.take());
        });
        CURRENT.with(|current| {
            current.replace(self.0.take());
        });
    }
}

pub(crate) fn restore_intervention() -> Option<RestoreIntervention> {
    RESTORE_INTERVENTION.with(|current| current.borrow().clone())
}

pub(crate) fn current() -> Option<(CommonActionOptions, RequestControl)> {
    CURRENT.with(|current| current.borrow().clone())
}

pub(crate) fn settle_cap(default: Duration) -> Duration {
    current().map_or(default, |(options, _)| {
        options
            .settle_ms
            .map(|value| Duration::from_secs_f64(value / 1_000.0))
            .unwrap_or_else(|| {
                if options.expect.is_some() || options.effect.is_some() {
                    Duration::from_millis(1_000)
                } else {
                    default
                }
            })
    })
}

pub(crate) fn full_effect() -> bool {
    current().is_some_and(|(options, _)| options.effect.is_some())
}

// NativeBatch foreground pointer delivery remains PID-routed. This scoped precondition keeps
// every native checkpoint honest without turning it into a foreground lease or moving the cursor.
pub(crate) fn frontmost_checkpoint(dispatched: bool) -> Result<(), EngineError> {
    let required = CURRENT.with(|current| {
        current
            .borrow()
            .as_ref()
            .is_some_and(|(options, _)| options.require_frontmost)
    });
    if !required {
        return Ok(());
    }
    let pid = RESTORE_INTERVENTION
        .with(|current| current.borrow().as_ref().map(|(_, status)| status.pid));
    if pid.is_some() && crate::app_activation::frontmost_pid() == pid {
        return Ok(());
    }
    if dispatched {
        Err(EngineError::ForegroundChanged)
    } else {
        Err(EngineError::Remote {code:"app_not_frontmost".into(),message:"Foreground batch delivery requires the observed app already in front; nothing was sent.".into(),outcome:mcu_protocol::Outcome::Refused})
    }
}
