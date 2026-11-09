use serde::{Deserialize, Serialize};

use crate::{CaptureDisplay, ElementFrame, RunningApplication};

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DisplayCaptureOptions {
    pub display_id: u32,
    #[serde(default)]
    pub apps: Option<Vec<String>>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DisplayCaptureWindow {
    pub window_id: u32,
    pub app: RunningApplication,
    #[serde(skip)]
    pub(crate) source_identity: Option<crate::ProcessOwnerIdentity>,
    pub frame: ElementFrame,
    pub redacted_regions: Vec<ElementFrame>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DisplayCapture {
    pub display: CaptureDisplay,
    pub pixel_width: u32,
    pub pixel_height: u32,
    pub windows: Vec<DisplayCaptureWindow>,
    pub excluded_windows: usize,
    /// Requested owners left out (blocked, never-capture, protected or not a regular app).
    #[serde(default)]
    pub excluded_apps: usize,
    /// Windows of never-capture apps left out.
    #[serde(default)]
    pub excluded_never_capture: usize,
    /// Windows left out because `apps` did not name their owner.
    #[serde(default)]
    pub not_requested: usize,
    pub redactions: usize,
    pub capture_engine: String,
    pub background: String,
    pub confirmation: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub png: Vec<u8>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub artifact: Option<crate::CaptureArtifact>,
    pub elapsed_ms: f64,
}
