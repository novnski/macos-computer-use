use crate::{ElementFrame, ObservedWindow, ScreenCapture};
use std::{
    collections::HashMap,
    sync::Arc,
    time::{Duration, Instant},
};

#[derive(Clone)]
pub(crate) struct Retained {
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
    pub owner: String,
    pub created: Instant,
    pub capture: Arc<ScreenCapture>,
    pub window: ObservedWindow,
    pub targets: HashMap<String, ElementFrame>,
}
#[derive(Default)]
pub(crate) struct PerceptionState {
    pub generation: u64,
    pub retained: HashMap<String, Retained>,
    pub visual: HashMap<String, VisualAuthority>,
}
impl PerceptionState {
    pub fn prune(&mut self) {
        self.visual
            .retain(|_, value| value.created.elapsed() < Duration::from_secs(60));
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
        while self.retained.len() > 16
            || self
                .retained
                .values()
                .map(|value| value.capture.png.len())
                .sum::<usize>()
                > 128 * 1024 * 1024
        {
            if let Some(key) = self
                .retained
                .iter()
                .min_by_key(|(_, value)| value.created)
                .map(|(key, _)| key.clone())
            {
                self.retained.remove(&key);
            } else {
                break;
            }
        }
    }
    pub fn clear_session(&mut self, session: &str) {
        self.retained.remove(session);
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
