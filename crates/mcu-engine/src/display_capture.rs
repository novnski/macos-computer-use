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
    pub redactions: usize,
    pub capture_engine: String,
    pub background: String,
    pub confirmation: String,
    pub png: Vec<u8>,
    pub elapsed_ms: f64,
}
