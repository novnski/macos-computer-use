/// A deliberately bounded Rust subset of the native wait contract. Conditions are level checks
/// against a fresh AX observation; no input is sent while waiting.
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "snake_case", tag = "kind", deny_unknown_fields)]
pub enum WaitCondition {
    ElementExists { identifier: String },
    ElementAbsent { identifier: String },
    ElementValue { identifier: String, equals: String },
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WaitOptions {
    pub target: AppTarget,
    pub condition: WaitCondition,
    pub timeout_ms: u64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WaitResult {
    pub met: bool,
    pub reason: String,
    pub checks: u32,
    pub elapsed_ms: u64,
    pub observation_id: Option<String>,
    pub elements: Option<Vec<ObservedElement>>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "snake_case", tag = "kind", deny_unknown_fields)]
pub enum SequenceStep {
    Native {
        request: Box<EngineRequest>,
        #[serde(default)]
        identifier: Option<String>,
    },
    Press {
        identifier: String,
    },
    AxAction {
        identifier: String,
        action: ObservedAction,
    },
    SetValue {
        identifier: String,
        text: String,
    },
    Wait {
        condition: WaitCondition,
        timeout_ms: u64,
    },
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SequenceOptions {
    pub observation_id: String,
    pub steps: Vec<SequenceStep>,
    #[serde(default)]
    pub name: Option<String>,
    pub timeout_ms: u64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SequenceStatus {
    Completed,
    Diverged,
    Uncertain,
    Interrupted,
    Cancelled,
    TimedOut,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SequenceStepResult {
    pub index: usize,
    pub status: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub action: Option<String>,
    /// None means delivery is unknown; this step must never be replayed.
    pub dispatched: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub effect: Option<ActionEffect>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error_code: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub wait_checks: Option<u32>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SequenceResult {
    pub run_id: String,
    pub name: Option<String>,
    pub status: SequenceStatus,
    pub steps: Vec<SequenceStepResult>,
    pub stopped_at: Option<usize>,
    pub observation_id: Option<String>,
    pub elements: Option<Vec<ObservedElement>>,
    pub requires_observation: bool,
    pub elapsed_ms: u64,
}
