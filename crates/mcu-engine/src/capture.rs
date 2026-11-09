use serde::{Deserialize, Serialize};

use crate::{AppTarget, ElementFrame, RunningApplication};

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CaptureOptions {
    pub target: AppTarget,
    #[serde(default)]
    pub window_id: Option<u32>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScreenCapture {
    pub app: RunningApplication,
    #[serde(skip)]
    pub(crate) source_identity: Option<crate::ProcessOwnerIdentity>,
    pub window_id: u32,
    pub frame: ElementFrame,
    pub pixel_width: u32,
    pub pixel_height: u32,
    pub pixels_per_point: f64,
    pub redactions: usize,
    pub redacted_regions: Vec<ElementFrame>,
    pub capture_engine: String,
    pub displays: Vec<CaptureDisplay>,
    pub confirmation: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub png: Vec<u8>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub artifact: Option<crate::CaptureArtifact>,
    pub elapsed_ms: f64,
    /// Engine-private source time survives post-capture privacy/OCR work; wire format stays stable.
    #[serde(skip)]
    pub(crate) source_time: Option<(std::time::Instant, String)>,
    /// Engine-private: which rule chose the window when none was requested.
    #[serde(skip)]
    pub(crate) window_choice: Option<&'static str>,
}

/// Geometry is in global desktop points. Rotation describes the physical display;
/// the window PNG is already upright and does not need this transform applied.
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CaptureDisplay {
    pub display_id: u32,
    pub frame: ElementFrame,
    pub pixel_width: u64,
    pub pixel_height: u64,
    pub scale_x: f64,
    pub scale_y: f64,
    pub rotation_degrees: f64,
}
