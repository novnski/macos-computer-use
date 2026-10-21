use serde::{Deserialize, Serialize};

use crate::ElementFrame;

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
