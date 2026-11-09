//! On-device perception over the guarded, privacy-masked native capture.
use crate::{ElementFrame, Observation, ObserveOptions};
use serde::{Deserialize, Serialize};

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default, deny_unknown_fields)]
pub struct ImageOptions {
    pub scale: f64,
    pub max_long_edge: u32,
    pub max_pixels: u32,
    pub format: String,
    pub quality: u8,
}
impl Default for ImageOptions {
    fn default() -> Self {
        Self {
            scale: 1.0,
            max_long_edge: 1568,
            max_pixels: 1_150_000,
            format: "png".into(),
            quality: 80,
        }
    }
}
impl ImageOptions {
    pub(crate) fn validate(&self) -> Result<(), crate::EngineError> {
        if !self.scale.is_finite()
            || !(0.1..=1.0).contains(&self.scale)
            || !(64..=8192).contains(&self.max_long_edge)
            || !(4096..=40_000_000).contains(&self.max_pixels)
            || !["png", "jpeg"].contains(&self.format.as_str())
            || !(1..=100).contains(&self.quality)
        {
            return Err(error(
                "invalid_input",
                "Invalid returned-image limits/format/quality",
            ));
        }
        Ok(())
    }
    pub(crate) fn size(&self, width: u32, height: u32) -> (u32, u32) {
        let factor = (f64::from(self.max_long_edge) / f64::from(width.max(height)))
            .min((f64::from(self.max_pixels) / (f64::from(width) * f64::from(height))).sqrt())
            .min(1.0)
            * self.scale;
        let mut width = (f64::from(width) * factor).floor().max(1.0) as u32;
        let mut height = (f64::from(height) * factor).floor().max(1.0) as u32;
        if u64::from(width) * u64::from(height) > u64::from(self.max_pixels) {
            if width >= height {
                width = (self.max_pixels / height).max(1);
            } else {
                height = (self.max_pixels / width).max(1);
            }
        }
        (width, height)
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default, deny_unknown_fields)]
pub struct TextReadOptions {
    pub level: String,
    pub languages: Vec<String>,
    pub language_correction: bool,
    pub min_confidence: f64,
    pub region: Option<ElementFrame>,
    pub image_region: Option<ElementFrame>,
    pub include_words: bool,
    pub structure: bool,
    pub max_lines: usize,
    pub max_chars: usize,
    pub min_text_height: Option<f64>,
    pub timeout_ms: u64,
}
impl Default for TextReadOptions {
    fn default() -> Self {
        Self {
            level: "accurate".into(),
            languages: vec![],
            language_correction: true,
            min_confidence: 0.0,
            region: None,
            image_region: None,
            include_words: false,
            structure: false,
            max_lines: 300,
            max_chars: 20_000,
            min_text_height: None,
            timeout_ms: 45_000,
        }
    }
}
impl TextReadOptions {
    pub(crate) fn validate(&self) -> Result<(), crate::EngineError> {
        if !["fast", "accurate"].contains(&self.level.as_str())
            || self.languages.len() > 16
            || self
                .languages
                .iter()
                .any(|value| value.is_empty() || value.len() > 32 || value.contains('\0'))
            || !self.min_confidence.is_finite()
            || !(0.0..=1.0).contains(&self.min_confidence)
            || !(1..=2000).contains(&self.max_lines)
            || !(1..=200_000).contains(&self.max_chars)
            || !(100..=60_000).contains(&self.timeout_ms)
            || self
                .min_text_height
                .is_some_and(|value| !value.is_finite() || !(0.0..=1000.0).contains(&value))
        {
            return Err(error("invalid_input", "Invalid OCR options"));
        }
        if self.region.is_some() && self.image_region.is_some() {
            return Err(error(
                "invalid_region",
                "Supply region or imageRegion, not both",
            ));
        }
        for region in [self.region, self.image_region].into_iter().flatten() {
            valid_region(region)?;
        }
        Ok(())
    }
}
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default, deny_unknown_fields)]
pub struct MarkOptions {
    pub max_marks: usize,
    pub min_size: f64,
    pub timeout_ms: u64,
    pub annotate: bool,
    pub level: String,
    pub sources: Vec<String>,
}
impl Default for MarkOptions {
    fn default() -> Self {
        Self {
            max_marks: 150,
            min_size: 8.0,
            timeout_ms: 45_000,
            annotate: true,
            level: "auto".into(),
            sources: vec!["ax".into(), "text".into(), "shapes".into()],
        }
    }
}
impl MarkOptions {
    pub(crate) fn validate(&self) -> Result<(), crate::EngineError> {
        if !(1..=500).contains(&self.max_marks)
            || !self.min_size.is_finite()
            || !(4.0..=200.0).contains(&self.min_size)
            || !(1000..=60_000).contains(&self.timeout_ms)
            || !["auto", "fast", "accurate"].contains(&self.level.as_str())
            || self.sources.is_empty()
            || self.sources.len() > 3
            || self
                .sources
                .iter()
                .any(|value| !["ax", "text", "shapes"].contains(&value.as_str()))
        {
            return Err(error("invalid_input", "Invalid marks options"));
        }
        Ok(())
    }
}
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PerceptionOptions {
    pub observe: ObserveOptions,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub search: Option<crate::SearchQuery>,
    #[serde(default)]
    pub window_id: Option<u32>,
    #[serde(default)]
    pub image: ImageOptions,
    #[serde(default)]
    pub text: Option<TextReadOptions>,
    #[serde(default)]
    pub marks: Option<MarkOptions>,
    #[serde(default)]
    pub include_screenshot: bool,
    /// Standalone screenshot authority uses returned-image pixels. Paired AX reads keep points.
    #[serde(default)]
    pub capture_authority: bool,
    /// Only callers explicitly prepared to receive a text-only result may enable this.
    #[serde(default)]
    pub allow_missing_screenshot: bool,
}
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ZoomOptions {
    #[serde(default)]
    pub region: Option<ElementFrame>,
    #[serde(default)]
    pub image_region: Option<ElementFrame>,
    #[serde(default)]
    pub image_size: Option<ImageSize>,
    #[serde(default)]
    pub window_id: Option<u32>,
    #[serde(default)]
    pub image: ImageOptions,
}
#[derive(Clone, Copy, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ImageSize {
    pub width: u32,
    pub height: u32,
}
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PerceptionImage {
    #[serde(default)]
    pub authority_mode: crate::ObservationAuthorityMode,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub coordinate_input: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub annotated: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub mark_count: Option<usize>,
    pub capture_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub display_id: Option<u32>,
    pub window_id: u32,
    pub mime_type: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub data: Vec<u8>,
    #[serde(skip)]
    pub(crate) source_bindings: Option<Vec<crate::CaptureSourceBinding>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub artifact: Option<crate::CaptureArtifact>,
    pub pixel_width: u32,
    pub pixel_height: u32,
    pub source_pixel_width: u32,
    pub source_pixel_height: u32,
    pub bounds: ElementFrame,
    pub pixels_per_point: f64,
    pub pixels_per_point_y: f64,
    pub captured_at: String,
    pub age_ms: u64,
    pub acted_since: bool,
    pub redactions: usize,
    pub redacted_regions: Vec<ElementFrame>,
    pub redaction: RedactionReport,
    pub source_region: ElementFrame,
    pub region: ElementFrame,
    pub image_region: ElementFrame,
    /// Display captures only: every drawn window, front to back.
    /// Window screenshots without windowId, when the app has several windows: which rule chose
    /// this one (`focused`, `main`, `on_screen`) and the others (ID and title, at most 8).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub window_choice: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub other_windows: Option<Vec<serde_json::Value>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub windows: Option<Vec<DisplayImageWindow>>,
    /// Display captures only: windows and apps left out, counted without names.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub excluded: Option<DisplayExcluded>,
    /// Display captures only: always `off`; tool approval belongs to the MCP host.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub app_rules: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub background: Option<String>,
}
/// How secure text fields were found for an image. Every returned image comes from complete,
/// unchanged secure-field scans before and after its pixels; an incomplete scan refuses it.
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RedactionReport {
    pub complete: bool,
    pub source: String,
    pub fill: String,
}
impl RedactionReport {
    pub fn scan() -> Self {
        Self {
            complete: true,
            source: "scan".into(),
            fill: "#787878".into(),
        }
    }
}
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DisplayImageWindow {
    pub window_id: u32,
    pub pid: i32,
    pub app: String,
    pub bundle_id: Option<String>,
    pub bounds: ElementFrame,
    pub layer: u32,
}
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DisplayExcluded {
    pub windows: usize,
    pub apps: usize,
    pub never_capture: usize,
    pub not_requested: usize,
}
/// Regions that touch a crop, so a zoom reports only the fills inside its image.
pub fn regions_in(regions: &[ElementFrame], crop: ElementFrame) -> Vec<ElementFrame> {
    regions
        .iter()
        .filter(|region| {
            region.x < crop.x + crop.width
                && crop.x < region.x + region.width
                && region.y < crop.y + crop.height
                && crop.y < region.y + region.height
        })
        .copied()
        .collect()
}
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OcrWord {
    pub id: String,
    pub text: String,
    pub bounds: ElementFrame,
}
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OcrLine {
    pub id: String,
    pub text: String,
    pub confidence: f64,
    pub bounds: ElementFrame,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub words: Vec<OcrWord>,
}
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OcrCaptureGeometry {
    pub scale: f64,
    pub scale_y: f64,
    pub captured_at: String,
    pub image_width: u32,
    pub image_height: u32,
    pub returned_pixel_width: u32,
    pub returned_pixel_height: u32,
    pub window_id: u32,
    pub bounds: ElementFrame,
    pub pixel_width: u32,
    pub pixel_height: u32,
    pub source_pixel_width: u32,
    pub source_pixel_height: u32,
    pub pixels_per_point: f64,
    pub pixels_per_point_y: f64,
}
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OcrResult {
    pub revision: u32,
    pub languages: Vec<String>,
    pub supported_languages: Vec<String>,
    pub coordinate_space: String,
    pub line_count: usize,
    pub recognized_lines: usize,
    pub below_min_confidence: usize,
    pub chars: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub word_count: Option<usize>,
    pub masked_secure_fields: usize,
    pub redactions: usize,
    pub model_state: String,
    pub timings: std::collections::BTreeMap<String, f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub level_fallback: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub region: Option<ElementFrame>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub image_region: Option<ElementFrame>,
    pub capture: OcrCaptureGeometry,
    pub engine: String,
    pub level: String,
    pub lines: Vec<OcrLine>,
    pub truncated: bool,
    pub blank_capture: bool,
    pub fallback: Option<String>,
    pub structure: Option<serde_json::Value>,
    pub elapsed_ms: f64,
}
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VisualMark {
    pub kind: String,
    pub sources: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub near: Option<String>,
    pub id: String,
    pub label: String,
    pub source: String,
    pub bounds: ElementFrame,
    // Pixel-only marks omit elementId (the documented marks contract), never send null.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub element_id: Option<String>,
    pub confidence: f64,
}
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MarksResult {
    pub items: Vec<VisualMark>,
    pub count: usize,
    pub total: usize,
    pub coordinate_space: String,
    pub capture: OcrCaptureGeometry,
    pub sources: std::collections::BTreeMap<String, usize>,
    pub blank_capture: bool,
    pub masked_secure_fields: usize,
    pub detector: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub text_level_reason: Option<String>,
    pub shape_errors: std::collections::BTreeMap<String, String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub possible_distraction: Option<serde_json::Value>,
    pub timings: std::collections::BTreeMap<String, f64>,
    pub marks: Vec<VisualMark>,
    pub truncated: bool,
    pub annotated: bool,
    pub text_level: String,
    pub errors: std::collections::BTreeMap<String, String>,
}
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScreenshotSkipped {
    pub code: String,
    pub message: String,
}
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PerceptionResult {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub search: Option<crate::SearchCounts>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ax_quality: Option<serde_json::Value>,
    pub observation: Observation,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub screenshot: Option<PerceptionImage>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub screenshot_skipped: Option<ScreenshotSkipped>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ocr: Option<OcrResult>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub marks: Option<MarksResult>,
    /// How the paired image was validated against the tree (docs/features/rust-paired-coherence.md).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub coherence: Option<serde_json::Value>,
    /// Attempts a settling UI needed; absent after one.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub capture_attempts: Option<u32>,
}

pub(crate) fn error(code: &str, message: &str) -> crate::EngineError {
    crate::EngineError::Remote {
        code: code.into(),
        message: message.into(),
        outcome: mcu_protocol::Outcome::Refused,
    }
}
/// IDs and counts only: window titles are application content.
pub(crate) fn captured_window_absent(
    window_id: u32,
    observation: &crate::Observation,
) -> crate::EngineError {
    let observed = observation
        .windows
        .iter()
        .map(|window| window.window_id)
        .collect::<Vec<_>>();
    error(
        "capture_mismatch",
        &format!(
            "Captured window was absent from the paired observation (captured {window_id}, observed {observed:?}, {} elements)",
            observation.elements.len(),
        ),
    )
}
pub(crate) fn valid_region(value: ElementFrame) -> Result<(), crate::EngineError> {
    if ![
        value.x,
        value.y,
        value.width,
        value.height,
        value.x + value.width,
        value.y + value.height,
    ]
    .into_iter()
    .all(f64::is_finite)
        || value.width <= 0.0
        || value.height <= 0.0
    {
        return Err(error(
            "invalid_region",
            "Region must be finite and have positive size",
        ));
    }
    Ok(())
}

impl OcrCaptureGeometry {
    pub(crate) fn from_capture(capture: &crate::ScreenCapture, width: u32, height: u32) -> Self {
        Self {
            window_id: capture.window_id,
            bounds: capture.frame,
            pixel_width: capture.pixel_width,
            pixel_height: capture.pixel_height,
            source_pixel_width: capture.pixel_width,
            source_pixel_height: capture.pixel_height,
            scale: f64::from(capture.pixel_width) / capture.frame.width,
            scale_y: f64::from(capture.pixel_height) / capture.frame.height,
            captured_at: capture
                .source_time
                .as_ref()
                .map(|(_, at)| at.clone())
                .unwrap_or_default(),
            image_width: width,
            image_height: height,
            returned_pixel_width: width,
            returned_pixel_height: height,
            pixels_per_point: f64::from(width) / capture.frame.width,
            pixels_per_point_y: f64::from(height) / capture.frame.height,
        }
    }
}
