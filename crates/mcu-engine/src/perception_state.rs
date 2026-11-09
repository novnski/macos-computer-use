use crate::{ElementFrame, ObservedWindow, ScreenCapture};
use std::{
    collections::HashMap,
    sync::Arc,
    time::{Duration, Instant},
};

#[derive(Clone)]
pub(crate) struct Retained {
    pub authority_mode: crate::ObservationAuthorityMode,
    pub capture: Arc<ScreenCapture>,
    pub id: String,
    pub captured_at: String,
    pub created: Instant,
    pub returned_width: u32,
    pub returned_height: u32,
    pub acted: bool,
}
#[derive(Clone)]
pub(crate) struct VisualAuthority {
    pub authority_mode: crate::ObservationAuthorityMode,
    pub authority_identities: Vec<(String, u64)>,
    pub owner: String,
    pub created: Instant,
    pub generation: u64,
    pub capture: Arc<ScreenCapture>,
    pub window: ObservedWindow,
    pub capture_space: Option<(u32, u32)>,
    pub targets: HashMap<String, ElementFrame>,
    pub intents: HashMap<String, serde_json::Value>,
}
#[derive(Clone)]
pub(crate) struct RetainedDisplay {
    pub capture: Arc<crate::DisplayCapture>,
    pub id: String,
    pub captured_at: String,
    pub created: Instant,
    pub returned_width: u32,
    pub returned_height: u32,
    pub acted: bool,
}
#[derive(Default)]
pub(crate) struct PerceptionState {
    pub generation: u64,
    pub retained: HashMap<String, Retained>,
    pub retained_display: HashMap<String, RetainedDisplay>,
    pub visual: HashMap<String, VisualAuthority>,
}
impl PerceptionState {
    /// Visual and coordinate authority follow the newest live capture of an app window across all
    /// sessions; it has no AX identity for dispatch to revalidate. AX looks stay per session.
    pub fn visual_for_session(&self, id: &str, session: &str) -> Option<VisualAuthority> {
        let authority = self.visual.get(id).filter(|value| value.owner == session)?;
        let superseded = self.visual.iter().any(|(other_id, other)| {
            other_id != id
                && other.capture.app.pid == authority.capture.app.pid
                && other.window.window_id == authority.window.window_id
                && other.created > authority.created
        });
        (!superseded).then(|| authority.clone())
    }

    pub fn prune(&mut self) {
        self.visual
            .retain(|_, value| value.created.elapsed() < Duration::from_secs(60));
        self.retained_display
            .retain(|_, value| value.created.elapsed() < Duration::from_secs(120));
        self.retained
            .retain(|_, value| value.created.elapsed() < Duration::from_secs(120));
        while self.visual.len() > 64
            || self
                .visual
                .values()
                .map(|value| value.capture.png.len())
                .sum::<usize>()
                > 128 * 1024 * 1024
        {
            if let Some(key) = self
                .visual
                .iter()
                .min_by_key(|(_, value)| value.created)
                .map(|(key, _)| key.clone())
            {
                self.visual.remove(&key);
            }
        }
        while self.retained.len() + self.retained_display.len() > 16
            || self
                .retained
                .values()
                .map(|value| value.capture.png.len())
                .sum::<usize>()
                + self
                    .retained_display
                    .values()
                    .map(|value| value.capture.png.len())
                    .sum::<usize>()
                > 128 * 1024 * 1024
        {
            let window = self
                .retained
                .iter()
                .min_by_key(|(_, value)| value.created)
                .map(|(key, value)| (key.clone(), value.created));
            let display = self
                .retained_display
                .iter()
                .min_by_key(|(_, value)| value.created)
                .map(|(key, value)| (key.clone(), value.created));
            match (window, display) {
                (Some((key, time)), Some((display_key, display_time))) => {
                    if time <= display_time {
                        self.retained.remove(&key);
                    } else {
                        self.retained_display.remove(&display_key);
                    }
                }
                (Some((key, _)), None) => {
                    self.retained.remove(&key);
                }
                (None, Some((key, _))) => {
                    self.retained_display.remove(&key);
                }
                _ => break,
            }
        }
    }
    pub fn clear_session(&mut self, session: &str) {
        self.retained.remove(session);
        self.retained_display.remove(session);
        self.visual.retain(|_, value| value.owner != session);
    }
}
pub(crate) fn intersects(a: ElementFrame, b: ElementFrame) -> bool {
    a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height
}
pub(crate) fn clip(a: ElementFrame, b: ElementFrame) -> Option<ElementFrame> {
    let x = a.x.max(b.x);
    let y = a.y.max(b.y);
    let right = (a.x + a.width).min(b.x + b.width);
    let bottom = (a.y + a.height).min(b.y + b.height);
    (right > x && bottom > y).then_some(ElementFrame {
        x,
        y,
        width: right - x,
        height: bottom - y,
    })
}
pub(crate) fn pixel_crop(
    frame: ElementFrame,
    width: u32,
    height: u32,
    screen: Option<ElementFrame>,
    image: Option<ElementFrame>,
    returned_width: u32,
    returned_height: u32,
) -> Result<ElementFrame, crate::EngineError> {
    let requested = if let Some(rect) = screen {
        ElementFrame {
            x: (rect.x - frame.x) * f64::from(width) / frame.width,
            y: (rect.y - frame.y) * f64::from(height) / frame.height,
            width: rect.width * f64::from(width) / frame.width,
            height: rect.height * f64::from(height) / frame.height,
        }
    } else if let Some(rect) = image {
        ElementFrame {
            x: rect.x * f64::from(width) / f64::from(returned_width),
            y: rect.y * f64::from(height) / f64::from(returned_height),
            width: rect.width * f64::from(width) / f64::from(returned_width),
            height: rect.height * f64::from(height) / f64::from(returned_height),
        }
    } else {
        ElementFrame {
            x: 0.0,
            y: 0.0,
            width: f64::from(width),
            height: f64::from(height),
        }
    };
    let rounded = ElementFrame {
        x: requested.x.floor(),
        y: requested.y.floor(),
        width: (requested.x + requested.width).ceil() - requested.x.floor(),
        height: (requested.y + requested.height).ceil() - requested.y.floor(),
    };
    clip(
        rounded,
        ElementFrame {
            x: 0.0,
            y: 0.0,
            width: f64::from(width),
            height: f64::from(height),
        },
    )
    .ok_or_else(|| {
        crate::perception::error(
            "invalid_region",
            "Region does not intersect the captured window",
        )
    })
}
pub(crate) fn screen_rect(
    frame: ElementFrame,
    width: u32,
    height: u32,
    pixels: ElementFrame,
) -> ElementFrame {
    ElementFrame {
        x: frame.x + pixels.x * frame.width / f64::from(width),
        y: frame.y + pixels.y * frame.height / f64::from(height),
        width: pixels.width * frame.width / f64::from(width),
        height: pixels.height * frame.height / f64::from(height),
    }
}
