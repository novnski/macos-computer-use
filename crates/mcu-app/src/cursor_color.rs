//! Stable distinct session colours. Wallpaper reads are restricted to system-owned resources.
use objc2::{AnyThread, MainThreadMarker, rc::Retained};
use objc2_app_kit::{NSBitmapImageRep, NSColor, NSScreen, NSWorkspace};
use objc2_foundation::NSData;
use serde_json::Value;
use std::{
    collections::{HashMap, HashSet},
    io::Read,
    path::PathBuf,
};
#[derive(Default)]
pub struct Colors {
    slots: HashMap<String, usize>,
    wallpaper: Option<Option<Retained<NSColor>>>,
}
impl Colors {
    pub fn source(&self, session: &str, settings: &Value) -> &'static str {
        if settings["cursorColor"] == "accent" {
            "accent"
        } else if settings["cursorColor"] == "wallpaper" && self.slots.get(session) == Some(&0) {
            if self.wallpaper.as_ref().is_some_and(Option::is_some) {
                "wallpaper"
            } else {
                "accent"
            }
        } else {
            "palette"
        }
    }
    pub fn retain(&mut self, sessions: &HashSet<&str>) {
        self.slots.retain(|s, _| sessions.contains(s.as_str()));
    }
    pub fn clear(&mut self) {
        self.slots.clear();
    }
    pub fn color(&mut self, session: &str, settings: &Value) -> Retained<NSColor> {
        let slot = if let Some(slot) = self.slots.get(session) {
            *slot
        } else {
            let mut slot = 0;
            while self.slots.values().any(|s| *s == slot) {
                slot += 1;
            }
            self.slots.insert(session.into(), slot);
            slot
        };
        if settings["cursorColor"] == "accent" {
            return NSColor::controlAccentColor();
        }
        if settings["cursorColor"] == "wallpaper" && slot == 0 {
            if self.wallpaper.is_none() {
                self.wallpaper = Some(wallpaper());
            }
            return self
                .wallpaper
                .as_ref()
                .and_then(|c| c.clone())
                .unwrap_or_else(NSColor::controlAccentColor);
        }
        let colors = [
            (0.45, 0.80, 0.66),
            (0.40, 0.67, 0.97),
            (0.94, 0.65, 0.37),
            (0.84, 0.51, 0.67),
        ];
        if let Some((r, g, b)) = colors.get(slot) {
            NSColor::colorWithSRGBRed_green_blue_alpha(*r, *g, *b, 1.)
        } else {
            NSColor::colorWithHue_saturation_brightness_alpha(
                (slot as f64 * 0.61803398875).fract(),
                0.56,
                0.86,
                1.,
            )
        }
    }
}
fn wallpaper() -> Option<Retained<NSColor>> {
    let mtm = MainThreadMarker::new()?;
    let screen = NSScreen::mainScreen(mtm)?;
    let url = NSWorkspace::sharedWorkspace().desktopImageURLForScreen(&screen)?;
    let raw = PathBuf::from(url.path()?.to_string());
    if !["/System/Library/", "/Library/Desktop Pictures/"]
        .iter()
        .any(|prefix| raw.starts_with(prefix))
    {
        return None;
    }
    let path = raw.canonicalize().ok()?;
    if !["/System/Library/", "/Library/Desktop Pictures/"]
        .iter()
        .any(|prefix| path.starts_with(prefix))
    {
        return None;
    }
    let mut file = std::fs::File::open(path).ok()?;
    let size = file.metadata().ok()?.len();
    if size > 16 * 1024 * 1024 {
        return None;
    }
    let mut bytes = Vec::new();
    file.by_ref()
        .take(16 * 1024 * 1024 + 1)
        .read_to_end(&mut bytes)
        .ok()?;
    let bitmap =
        NSBitmapImageRep::initWithData(NSBitmapImageRep::alloc(), &NSData::with_bytes(&bytes))?;
    let (w, h) = (bitmap.pixelsWide(), bitmap.pixelsHigh());
    if w <= 0 || h <= 0 {
        return None;
    }
    bitmap.colorAtX_y(w / 2, h / 2)
}
