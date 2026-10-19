//! Typed native engine boundary shared by the future GPUI app and external transports.
//!
//! Phase 2 intentionally starts with side-effect-free reads. Permission probes never request a
//! grant and app discovery never activates an application. Mutations remain owned by Swift until
//! their observation, consent and uncertain-outcome contracts are ported and gated.

use mcu_protocol::{Outcome, TraceContext};
use mcu_telemetry::{SafeLabel, Telemetry};
use serde::{Deserialize, Serialize};
use thiserror::Error;

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "snake_case", tag = "method")]
pub enum EngineRequest {
    Snapshot,
    Permissions,
    Applications,
    Observe(ObserveOptions),
    Capture(CaptureOptions),
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "snake_case", tag = "method", content = "data")]
pub enum EngineResponse {
    Snapshot(EngineSnapshot),
    Permissions(Permissions),
    Applications(ApplicationSnapshot),
    Observe(Observation),
    Capture(ScreenCapture),
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EngineSnapshot {
    pub runtime: String,
    pub phase: String,
    pub platform: PlatformCapabilities,
    pub permissions: Permissions,
    pub applications: ApplicationSnapshot,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PlatformCapabilities {
    pub os: String,
    pub architecture: String,
    pub os_version: String,
    pub accessibility_api: bool,
    pub screen_capture_api: bool,
    pub gpui_shell: bool,
}

#[derive(Clone, Copy, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Permissions {
    pub accessibility: bool,
    pub screen_recording: bool,
    /// Permission reads in this phase are passive and never raise a system prompt.
    pub passive: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApplicationSnapshot {
    pub frontmost: Option<RunningApplication>,
    pub running: Vec<RunningApplication>,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RunningApplication {
    pub pid: i32,
    pub name: String,
    pub bundle_id: Option<String>,
    pub active: bool,
    pub activation_policy: ActivationPolicy,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "snake_case", tag = "kind")]
pub enum AppTarget {
    Frontmost,
    Pid { pid: i32 },
    Query { query: String },
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ObserveOptions {
    pub target: AppTarget,
    pub limit: usize,
    pub max_depth: usize,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CaptureOptions {
    pub target: AppTarget,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScreenCapture {
    pub app: RunningApplication,
    pub window_id: u32,
    pub frame: ElementFrame,
    pub pixel_width: u32,
    pub pixel_height: u32,
    pub png: Vec<u8>,
    pub elapsed_ms: f64,
}

impl ObserveOptions {
    pub fn bounded(target: AppTarget, limit: usize, max_depth: usize) -> Self {
        Self {
            target,
            limit: limit.clamp(1, 2_000),
            max_depth: max_depth.clamp(1, 32),
        }
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Observation {
    pub app: RunningApplication,
    pub elements: Vec<ObservedElement>,
    pub truncated: bool,
    pub elapsed_ms: f64,
    pub content_policy: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ObservedElement {
    pub id: String,
    pub depth: usize,
    pub role: Option<String>,
    pub title: Option<String>,
    /// Static label text only. Editable/control values stay unread in this phase.
    pub text: Option<String>,
    pub description: Option<String>,
    pub identifier: Option<String>,
    pub enabled: Option<bool>,
    pub focused: Option<bool>,
    pub child_count: usize,
    pub frame: Option<ElementFrame>,
}

#[derive(Clone, Copy, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ElementFrame {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ActivationPolicy {
    Regular,
    Accessory,
}

#[derive(Debug, Error)]
pub enum EngineError {
    #[error("native engine is available only on macOS")]
    UnsupportedPlatform,
    #[error("native application discovery failed: {0}")]
    ApplicationDiscovery(String),
    #[error("target application was not found")]
    ApplicationNotFound,
    #[error("target application is ambiguous ({0} matches)")]
    ApplicationAmbiguous(usize),
    #[error("Accessibility permission is not allowed; no prompt was shown")]
    AccessibilityNotAllowed,
    #[error("Accessibility read failed: {0}")]
    AccessibilityRead(String),
    #[error("Screen Recording permission is not allowed; no prompt was shown")]
    ScreenRecordingNotAllowed,
    #[error("no on-screen CoreGraphics window matched the target app")]
    WindowNotFound,
    #[error("window capture failed: {0}")]
    Capture(String),
}

pub trait EngineService: Send + Sync {
    fn handle(
        &self,
        request: EngineRequest,
        trace: TraceContext,
    ) -> Result<EngineResponse, EngineError>;
}

#[derive(Clone)]
pub struct LocalEngine {
    telemetry: Telemetry,
}

impl LocalEngine {
    pub fn new(telemetry: Telemetry) -> Self {
        Self { telemetry }
    }

    pub fn snapshot(&self, trace: TraceContext) -> Result<EngineSnapshot, EngineError> {
        match self.handle(EngineRequest::Snapshot, trace)? {
            EngineResponse::Snapshot(snapshot) => Ok(snapshot),
            _ => unreachable!("snapshot request returned the wrong response"),
        }
    }

    pub fn observe(
        &self,
        options: ObserveOptions,
        trace: TraceContext,
    ) -> Result<Observation, EngineError> {
        match self.handle(EngineRequest::Observe(options), trace)? {
            EngineResponse::Observe(observation) => Ok(observation),
            _ => unreachable!("observe request returned the wrong response"),
        }
    }

    pub fn capture(
        &self,
        options: CaptureOptions,
        trace: TraceContext,
    ) -> Result<ScreenCapture, EngineError> {
        match self.handle(EngineRequest::Capture(options), trace)? {
            EngineResponse::Capture(capture) => Ok(capture),
            _ => unreachable!("capture request returned the wrong response"),
        }
    }
}

impl EngineService for LocalEngine {
    fn handle(
        &self,
        request: EngineRequest,
        trace: TraceContext,
    ) -> Result<EngineResponse, EngineError> {
        let operation = match request {
            EngineRequest::Snapshot => "engine.snapshot",
            EngineRequest::Permissions => "engine.permissions",
            EngineRequest::Applications => "engine.applications",
            EngineRequest::Observe(_) => "engine.observe",
            EngineRequest::Capture(_) => "engine.capture",
        };
        let mut span = self
            .telemetry
            .span(SafeLabel::from_static(operation), trace);
        let result = match request {
            EngineRequest::Snapshot => native::snapshot().map(EngineResponse::Snapshot),
            EngineRequest::Permissions => Ok(EngineResponse::Permissions(native::permissions())),
            EngineRequest::Applications => native::applications().map(EngineResponse::Applications),
            EngineRequest::Observe(options) => {
                native::observe(&options).map(EngineResponse::Observe)
            }
            EngineRequest::Capture(options) => {
                native::capture(&options).map(EngineResponse::Capture)
            }
        };
        match &result {
            Ok(EngineResponse::Snapshot(snapshot)) => {
                span.count("applications", snapshot.applications.running.len() as u64);
                span.finish(Outcome::Success, None);
            }
            Ok(EngineResponse::Applications(applications)) => {
                span.count("applications", applications.running.len() as u64);
                span.finish(Outcome::Success, None);
            }
            Ok(EngineResponse::Permissions(_)) => span.finish(Outcome::Success, None),
            Ok(EngineResponse::Observe(observation)) => {
                span.count("elements", observation.elements.len() as u64);
                span.finish(Outcome::Success, None);
            }
            Ok(EngineResponse::Capture(capture)) => {
                span.count("pngBytes", capture.png.len() as u64);
                span.count(
                    "pixels",
                    u64::from(capture.pixel_width) * u64::from(capture.pixel_height),
                );
                span.finish(Outcome::Success, None);
            }
            Err(_) => span.finish(
                Outcome::Error,
                Some(SafeLabel::from_static("native_read_failed")),
            ),
        }
        result
    }
}

#[cfg(target_os = "macos")]
mod native {
    use std::ffi::c_void;
    use std::time::Instant;

    use accessibility::{AXAttribute, AXUIElement, AXUIElementAttributes};
    use accessibility_sys::{
        AXIsProcessTrusted, AXValueGetType, AXValueGetValue, AXValueRef, kAXPositionAttribute,
        kAXSizeAttribute, kAXValueTypeCGPoint, kAXValueTypeCGSize,
    };
    use core_foundation::{
        base::{CFType, TCFType},
        dictionary::CFDictionary,
        number::CFNumber,
        string::CFString,
    };
    use core_graphics::access::ScreenCaptureAccess;
    use core_graphics::{
        geometry::{CGPoint, CGRect, CGSize},
        window::{
            CGWindowID, create_description_from_array, create_image, create_window_list,
            kCGNullWindowID, kCGWindowBounds, kCGWindowImageBestResolution,
            kCGWindowImageBoundsIgnoreFraming, kCGWindowLayer, kCGWindowListExcludeDesktopElements,
            kCGWindowListOptionIncludingWindow, kCGWindowListOptionOnScreenOnly, kCGWindowNumber,
            kCGWindowOwnerPID,
        },
    };
    use objc2_app_kit::{NSApplicationActivationPolicy, NSRunningApplication, NSWorkspace};
    use objc2_foundation::NSProcessInfo;

    use super::{
        ActivationPolicy, AppTarget, ApplicationSnapshot, CaptureOptions, ElementFrame,
        EngineError, EngineSnapshot, Observation, ObserveOptions, ObservedElement, Permissions,
        PlatformCapabilities, RunningApplication, ScreenCapture,
    };

    pub fn snapshot() -> Result<EngineSnapshot, EngineError> {
        Ok(EngineSnapshot {
            runtime: "rust".to_string(),
            phase: "native_read_path".to_string(),
            platform: platform(),
            permissions: permissions(),
            applications: applications()?,
        })
    }

    pub fn platform() -> PlatformCapabilities {
        let version = NSProcessInfo::processInfo()
            .operatingSystemVersionString()
            .to_string();
        let architecture = match std::env::consts::ARCH {
            "aarch64" => "arm64",
            value => value,
        };
        PlatformCapabilities {
            os: "macos".to_string(),
            architecture: architecture.to_string(),
            os_version: format!("macOS {version}"),
            accessibility_api: true,
            screen_capture_api: true,
            gpui_shell: true,
        }
    }

    pub fn permissions() -> Permissions {
        // SAFETY: AXIsProcessTrusted is a parameterless, read-only system permission query.
        let accessibility = unsafe { AXIsProcessTrusted() };
        Permissions {
            accessibility,
            screen_recording: ScreenCaptureAccess.preflight(),
            passive: true,
        }
    }

    pub fn applications() -> Result<ApplicationSnapshot, EngineError> {
        let workspace = NSWorkspace::sharedWorkspace();
        let frontmost = workspace
            .frontmostApplication()
            .as_deref()
            .and_then(application);
        let mut running = workspace
            .runningApplications()
            .iter()
            .filter_map(|app| application(&app))
            .collect::<Vec<_>>();
        running.sort_by(|left, right| {
            left.name
                .to_ascii_lowercase()
                .cmp(&right.name.to_ascii_lowercase())
                .then_with(|| left.pid.cmp(&right.pid))
        });
        Ok(ApplicationSnapshot { frontmost, running })
    }

    pub fn observe(options: &ObserveOptions) -> Result<Observation, EngineError> {
        if !permissions().accessibility {
            return Err(EngineError::AccessibilityNotAllowed);
        }
        let started = Instant::now();
        let app = resolve(&options.target)?;
        let root = AXUIElement::application(app.pid);
        root.set_messaging_timeout(2.5)
            .map_err(|error| EngineError::AccessibilityRead(error.to_string()))?;
        let entry = root
            .focused_window()
            .or_else(|_| root.main_window())
            .unwrap_or_else(|_| root.clone());
        let mut elements = Vec::with_capacity(options.limit.min(256));
        let mut truncated = false;
        visit(&entry, 0, options, &mut elements, &mut truncated);
        Ok(Observation {
            app,
            elements,
            truncated,
            elapsed_ms: started.elapsed().as_secs_f64() * 1_000.0,
            content_policy: "static_text_only_no_editable_values".to_string(),
        })
    }

    pub fn capture(options: &CaptureOptions) -> Result<ScreenCapture, EngineError> {
        let current_permissions = permissions();
        if !current_permissions.accessibility {
            return Err(EngineError::AccessibilityNotAllowed);
        }
        if !current_permissions.screen_recording {
            return Err(EngineError::ScreenRecordingNotAllowed);
        }
        let started = Instant::now();
        let app = resolve(&options.target)?;
        let root = AXUIElement::application(app.pid);
        root.set_messaging_timeout(2.5)
            .map_err(|error| EngineError::AccessibilityRead(error.to_string()))?;
        let window = root
            .focused_window()
            .or_else(|_| root.main_window())
            .map_err(|error| EngineError::AccessibilityRead(error.to_string()))?;
        let frame = frame(&window).ok_or_else(|| {
            EngineError::AccessibilityRead("focused window has no finite frame".to_string())
        })?;
        let (window_id, bounds) = core_graphics_window(app.pid, frame)?;
        let image = create_image(
            bounds,
            kCGWindowListOptionIncludingWindow,
            window_id,
            kCGWindowImageBoundsIgnoreFraming | kCGWindowImageBestResolution,
        )
        .ok_or_else(|| EngineError::Capture("CoreGraphics returned no image".to_string()))?;
        let pixel_width = u32::try_from(image.width())
            .map_err(|_| EngineError::Capture("image width exceeds u32".to_string()))?;
        let pixel_height = u32::try_from(image.height())
            .map_err(|_| EngineError::Capture("image height exceeds u32".to_string()))?;
        let png = encode_png(&image)?;
        Ok(ScreenCapture {
            app,
            window_id,
            frame,
            pixel_width,
            pixel_height,
            png,
            elapsed_ms: started.elapsed().as_secs_f64() * 1_000.0,
        })
    }

    fn core_graphics_window(
        pid: i32,
        expected: ElementFrame,
    ) -> Result<(CGWindowID, CGRect), EngineError> {
        let list = create_window_list(
            kCGWindowListOptionOnScreenOnly | kCGWindowListExcludeDesktopElements,
            kCGNullWindowID,
        )
        .ok_or(EngineError::WindowNotFound)?;
        let descriptions =
            create_description_from_array(list).ok_or(EngineError::WindowNotFound)?;
        // SAFETY: these are immortal CoreGraphics key constants; the get-rule wrappers retain
        // them for the duration of the local CFString values.
        let owner_key = unsafe { CFString::wrap_under_get_rule(kCGWindowOwnerPID) };
        let layer_key = unsafe { CFString::wrap_under_get_rule(kCGWindowLayer) };
        let number_key = unsafe { CFString::wrap_under_get_rule(kCGWindowNumber) };
        let bounds_key = unsafe { CFString::wrap_under_get_rule(kCGWindowBounds) };
        let mut candidates = Vec::new();
        for description in descriptions.iter() {
            if dictionary_number(&description, &owner_key) != Some(i64::from(pid))
                || dictionary_number(&description, &layer_key) != Some(0)
            {
                continue;
            }
            let Some(window_id) = dictionary_number(&description, &number_key)
                .and_then(|value| u32::try_from(value).ok())
            else {
                continue;
            };
            let Some(bounds) = description
                .find(&bounds_key)
                .and_then(|value| value.downcast::<CFDictionary>())
                .and_then(|value| CGRect::from_dict_representation(&value))
            else {
                continue;
            };
            let score = (bounds.origin.x - expected.x).abs()
                + (bounds.origin.y - expected.y).abs()
                + (bounds.size.width - expected.width).abs()
                + (bounds.size.height - expected.height).abs();
            if score.is_finite() {
                candidates.push((score, window_id, bounds));
            }
        }
        candidates.sort_by(|left, right| left.0.total_cmp(&right.0));
        candidates
            .into_iter()
            .next()
            .map(|(_, id, bounds)| (id, bounds))
            .ok_or(EngineError::WindowNotFound)
    }

    fn dictionary_number(
        dictionary: &CFDictionary<CFString, CFType>,
        key: &CFString,
    ) -> Option<i64> {
        dictionary.find(key)?.downcast::<CFNumber>()?.to_i64()
    }

    fn encode_png(image: &core_graphics::image::CGImage) -> Result<Vec<u8>, EngineError> {
        let width = image.width();
        let height = image.height();
        if width == 0
            || height == 0
            || image.bits_per_component() != 8
            || image.bits_per_pixel() != 32
        {
            return Err(EngineError::Capture(format!(
                "unsupported CoreGraphics image {}x{} {}bpc {}bpp",
                width,
                height,
                image.bits_per_component(),
                image.bits_per_pixel()
            )));
        }
        let row_bytes = image.bytes_per_row();
        let data = image.data();
        let source = data.bytes();
        let required = row_bytes
            .checked_mul(height)
            .ok_or_else(|| EngineError::Capture("image byte count overflow".to_string()))?;
        if source.len() < required || row_bytes < width.saturating_mul(4) {
            return Err(EngineError::Capture(
                "CoreGraphics image buffer is shorter than its geometry".to_string(),
            ));
        }
        let mut rgba = vec![0_u8; width.saturating_mul(height).saturating_mul(4)];
        for y in 0..height {
            for x in 0..width {
                let input = y * row_bytes + x * 4;
                let output = (y * width + x) * 4;
                // CGWindow images are 8-bit little-endian premultiplied-first (BGRA in memory).
                rgba[output] = source[input + 2];
                rgba[output + 1] = source[input + 1];
                rgba[output + 2] = source[input];
                rgba[output + 3] = source[input + 3];
            }
        }
        let width = u32::try_from(width)
            .map_err(|_| EngineError::Capture("PNG width exceeds u32".to_string()))?;
        let height = u32::try_from(height)
            .map_err(|_| EngineError::Capture("PNG height exceeds u32".to_string()))?;
        let mut encoded = Vec::new();
        {
            let mut encoder = png::Encoder::new(&mut encoded, width, height);
            encoder.set_color(png::ColorType::Rgba);
            encoder.set_depth(png::BitDepth::Eight);
            let mut writer = encoder
                .write_header()
                .map_err(|error| EngineError::Capture(error.to_string()))?;
            writer
                .write_image_data(&rgba)
                .map_err(|error| EngineError::Capture(error.to_string()))?;
        }
        Ok(encoded)
    }

    fn resolve(target: &AppTarget) -> Result<RunningApplication, EngineError> {
        let workspace = NSWorkspace::sharedWorkspace();
        if matches!(target, AppTarget::Frontmost) {
            return workspace
                .frontmostApplication()
                .as_deref()
                .and_then(application)
                .ok_or(EngineError::ApplicationNotFound);
        }
        let mut matches = workspace
            .runningApplications()
            .iter()
            .filter_map(|candidate| {
                let app = application(&candidate)?;
                let matched = match target {
                    AppTarget::Pid { pid } => app.pid == *pid,
                    AppTarget::Query { query } => {
                        app.name.eq_ignore_ascii_case(query)
                            || app
                                .bundle_id
                                .as_deref()
                                .is_some_and(|bundle| bundle.eq_ignore_ascii_case(query))
                    }
                    AppTarget::Frontmost => false,
                };
                matched.then_some(app)
            })
            .collect::<Vec<_>>();
        match matches.len() {
            0 => Err(EngineError::ApplicationNotFound),
            1 => Ok(matches.remove(0)),
            count => Err(EngineError::ApplicationAmbiguous(count)),
        }
    }

    fn visit(
        element: &AXUIElement,
        depth: usize,
        options: &ObserveOptions,
        rows: &mut Vec<ObservedElement>,
        truncated: &mut bool,
    ) {
        if rows.len() >= options.limit {
            *truncated = true;
            return;
        }
        let children = element.children().ok();
        let child_count = children
            .as_ref()
            .and_then(|value| usize::try_from(value.len()).ok())
            .unwrap_or(0);
        let role = element.role().ok().map(|value| value.to_string());
        let text = (role.as_deref() == Some("AXStaticText"))
            .then(|| {
                element
                    .value()
                    .ok()?
                    .downcast::<CFString>()
                    .map(|value| value.to_string())
            })
            .flatten();
        rows.push(ObservedElement {
            id: format!("r{}", rows.len() + 1),
            depth,
            role,
            title: element.title().ok().map(|value| value.to_string()),
            text,
            description: element.description().ok().map(|value| value.to_string()),
            identifier: element.identifier().ok().map(|value| value.to_string()),
            enabled: element.enabled().ok().map(bool::from),
            focused: element.focused().ok().map(bool::from),
            child_count,
            frame: frame(element),
        });
        if depth >= options.max_depth {
            if child_count > 0 {
                *truncated = true;
            }
            return;
        }
        if let Some(children) = children {
            for child in children.iter() {
                visit(&child, depth + 1, options, rows, truncated);
                if rows.len() >= options.limit {
                    *truncated = true;
                    break;
                }
            }
        }
    }

    fn frame(element: &AXUIElement) -> Option<ElementFrame> {
        let position = ax_point(element, kAXPositionAttribute)?;
        let size = ax_size(element, kAXSizeAttribute)?;
        if !position.x.is_finite()
            || !position.y.is_finite()
            || !size.width.is_finite()
            || !size.height.is_finite()
            || size.width < 0.0
            || size.height < 0.0
        {
            return None;
        }
        Some(ElementFrame {
            x: position.x,
            y: position.y,
            width: size.width,
            height: size.height,
        })
    }

    fn ax_point(element: &AXUIElement, name: &'static str) -> Option<CGPoint> {
        let attribute: AXAttribute<CFType> = AXAttribute::new(&CFString::from_static_string(name));
        let value = element.attribute(&attribute).ok()?;
        use core_foundation::base::TCFType as _;
        let reference = value.as_CFTypeRef().cast_mut().cast() as AXValueRef;
        // SAFETY: `value` is a retained CF object and remains alive through this function.
        if unsafe { AXValueGetType(reference) } != kAXValueTypeCGPoint {
            return None;
        }
        let mut point = CGPoint::new(0.0, 0.0);
        // SAFETY: the AX value type was checked as CGPoint and `point` is valid writable storage.
        unsafe {
            AXValueGetValue(
                reference,
                kAXValueTypeCGPoint,
                (&raw mut point).cast::<c_void>(),
            )
        }
        .then_some(point)
    }

    fn ax_size(element: &AXUIElement, name: &'static str) -> Option<CGSize> {
        let attribute: AXAttribute<CFType> = AXAttribute::new(&CFString::from_static_string(name));
        let value = element.attribute(&attribute).ok()?;
        use core_foundation::base::TCFType as _;
        let reference = value.as_CFTypeRef().cast_mut().cast() as AXValueRef;
        // SAFETY: `value` is a retained CF object and remains alive through this function.
        if unsafe { AXValueGetType(reference) } != kAXValueTypeCGSize {
            return None;
        }
        let mut size = CGSize::new(0.0, 0.0);
        // SAFETY: the AX value type was checked as CGSize and `size` is valid writable storage.
        unsafe {
            AXValueGetValue(
                reference,
                kAXValueTypeCGSize,
                (&raw mut size).cast::<c_void>(),
            )
        }
        .then_some(size)
    }

    fn application(app: &NSRunningApplication) -> Option<RunningApplication> {
        let activation_policy = match app.activationPolicy() {
            NSApplicationActivationPolicy::Regular => ActivationPolicy::Regular,
            NSApplicationActivationPolicy::Accessory => ActivationPolicy::Accessory,
            _ => return None,
        };
        let pid = app.processIdentifier();
        let name = app.localizedName()?.to_string();
        if pid <= 0 || name.trim().is_empty() {
            return None;
        }
        Some(RunningApplication {
            pid,
            name,
            bundle_id: app.bundleIdentifier().map(|value| value.to_string()),
            active: app.isActive(),
            activation_policy,
        })
    }
}

#[cfg(not(target_os = "macos"))]
mod native {
    use super::{
        ApplicationSnapshot, CaptureOptions, EngineError, EngineSnapshot, Observation,
        ObserveOptions, Permissions, ScreenCapture,
    };

    pub fn snapshot() -> Result<EngineSnapshot, EngineError> {
        Err(EngineError::UnsupportedPlatform)
    }

    pub fn permissions() -> Permissions {
        Permissions {
            accessibility: false,
            screen_recording: false,
            passive: true,
        }
    }

    pub fn applications() -> Result<ApplicationSnapshot, EngineError> {
        Err(EngineError::UnsupportedPlatform)
    }

    pub fn observe(_options: &ObserveOptions) -> Result<Observation, EngineError> {
        Err(EngineError::UnsupportedPlatform)
    }

    pub fn capture(_options: &CaptureOptions) -> Result<ScreenCapture, EngineError> {
        Err(EngineError::UnsupportedPlatform)
    }
}
