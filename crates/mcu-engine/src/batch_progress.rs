//! Content-free, request-scoped native-batch step progress.
use serde::{Deserialize, Serialize};

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum BatchStepKind {
    Click,
    SetValue,
    TypeText,
    PressKey,
    Scroll,
    Drag,
    Move,
    Wait,
    Capture,
}

impl BatchStepKind {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Click => "click",
            Self::SetValue => "set_value",
            Self::TypeText => "type_text",
            Self::PressKey => "press_key",
            Self::Scroll => "scroll",
            Self::Drag => "drag",
            Self::Move => "move",
            Self::Wait => "wait",
            Self::Capture => "capture",
        }
    }

    pub(crate) fn from_name(value: &str) -> Option<Self> {
        Some(match value {
            "click" => Self::Click,
            "set_value" => Self::SetValue,
            "type_text" => Self::TypeText,
            "press_key" => Self::PressKey,
            "scroll" => Self::Scroll,
            "drag" => Self::Drag,
            "move" => Self::Move,
            "wait" => Self::Wait,
            "capture" => Self::Capture,
            _ => return None,
        })
    }
}

/// A validated step has entered; this does not establish dispatch or completion.
#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct BatchProgress {
    pub index: u8,
    pub total: u8,
    pub kind: BatchStepKind,
}

impl BatchProgress {
    pub(crate) fn valid(self) -> bool {
        self.total > 0 && self.total <= 50 && self.index < self.total
    }
}
