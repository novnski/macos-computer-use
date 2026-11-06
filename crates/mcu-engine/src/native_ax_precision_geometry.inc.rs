#[derive(Clone)]
struct PreciseAxis {
    bar: Option<AXUIElement>,
    value: Option<f64>,
    settable: bool,
    content: Option<f64>,
    visible: f64,
    /// Thickness of the crossing bar: the length a legacy scroller takes from this axis.
    gutter: f64,
}
impl PreciseAxis {
    fn range(&self) -> Option<f64> {
        self.content
            .map(|content| (content - self.visible).max(0.0))
    }
    fn offset(&self) -> Option<f64> {
        self.value
            .zip(self.range())
            .map(|(value, range)| value * range)
    }
    fn json(&self) -> serde_json::Value {
        let mut row = serde_json::json!({"available":self.bar.is_some(),"settable":self.settable,"visibleLength":self.visible});
        for (key, value) in [
            ("value", self.value),
            ("contentLength", self.content),
            ("offset", self.offset()),
            ("maxOffset", self.range()),
        ] {
            if let Some(value) = value {
                row[key] = serde_json::json!(value);
            }
        }
        row
    }
}
#[derive(Clone)]
struct PreciseGeometry {
    frame: ElementFrame,
    visible: ElementFrame,
    vertical: PreciseAxis,
    horizontal: PreciseAxis,
    source: &'static str,
}
impl PreciseGeometry {
    fn changed(&self, other: &Self) -> bool {
        scroll_value_changed(self.vertical.value, other.vertical.value)
            || scroll_value_changed(self.horizontal.value, other.horizontal.value)
            || !same_frame(Some(self.frame), Some(other.frame))
    }
    fn json(&self) -> serde_json::Value {
        let mut row = serde_json::json!({"frame":precise_frame_json(self.frame),"vertical":self.vertical.json(),"horizontal":self.horizontal.json(),"contentSizeSource":self.source});
        if let (Some(x), Some(y)) = (self.horizontal.offset(), self.vertical.offset()) {
            row["visibleRect"] = serde_json::json!({"x":x,"y":y,"width":self.visible.width,"height":self.visible.height});
        }
        row
    }
}
struct PreciseMeasured {
    vertical: Option<f64>,
    horizontal: Option<f64>,
    visible: (f64, f64),
    /// Scroller style proven by how far this area's content actually moved.
    legacy: Option<bool>,
    at: Instant,
}
static PRECISE_MEASURED: OnceLock<Mutex<HashMap<(i32, u64), PreciseMeasured>>> = OnceLock::new();
/// A style proven for this exact area outranks the process-wide preference, which a scroll view
/// can override and which depends on the engine process settling AppKit's first lookup.
fn precise_area_legacy(area: &AXUIElement, pid: i32, preferred: bool) -> bool {
    PRECISE_MEASURED
        .get_or_init(|| Mutex::new(HashMap::new()))
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
        .get(&(pid, unsafe { CFHash(area.as_CFTypeRef()) } as u64))
        .filter(|measured| measured.at.elapsed() < Duration::from_secs(60))
        .and_then(|measured| measured.legacy)
        .unwrap_or(preferred)
}
fn precise_enclosing(
    element: &AXUIElement,
    reveal: bool,
    checkpoint: &mut impl FnMut() -> Result<(), EngineError>,
) -> Result<AXUIElement, EngineError> {
    let mut budget = NativeAxReadBudget::successor(Instant::now() + Duration::from_millis(700));
    budget.per_read = Duration::from_millis(100);
    let mut current = if reveal {
        budget.read(element, || element.parent())
    } else {
        Some(element.clone())
    };
    for _ in 0..40 {
        checkpoint()?;
        if budget.exhausted() {
            return Err(ax_primitive_error(
                "scroll_geometry_unavailable",
                "The scroll-area ancestor read did not complete within its budget.",
                false,
            ));
        }
        let Some(item) = current else { break };
        if budget
            .read(&item, || item.role())
            .is_some_and(|role| role == kAXScrollAreaRole)
        {
            return Ok(item);
        }
        current = budget.read(&item, || item.parent());
    }
    Err(ax_primitive_error(
        if reveal {
            "not_in_scroll_area"
        } else {
            "not_scrollable"
        },
        "The target has no enclosing accessible scroll area.",
        false,
    ))
}
fn precise_legacy_scrollers(
    checkpoint: &mut impl FnMut() -> Result<(), EngineError>,
) -> Result<bool, EngineError> {
    static PRIMED: OnceLock<Instant> = OnceLock::new();
    fn style() -> isize {
        objc2::runtime::AnyClass::get(c"NSScroller")
            .map(|class| unsafe { objc2::msg_send![class, preferredScrollerStyle] })
            .unwrap_or(1)
    }
    let first = PRIMED.get_or_init(|| {
        let _ = style();
        Instant::now()
    });
    // AppKit's asynchronous first preference lookup initially reports overlay. Trust it only
    // after it settles, just as the retained Swift implementation does; no UI is opened.
    while first.elapsed() < Duration::from_millis(1500) {
        checkpoint()?;
        std::thread::sleep(Duration::from_millis(20));
    }
    checkpoint()?;
    Ok(style() == 0)
}
fn precise_element_attr(
    element: &AXUIElement,
    name: &'static str,
    budget: &mut NativeAxReadBudget,
) -> Option<AXUIElement> {
    let attr = AXAttribute::<CFType>::new(&CFString::from_static_string(name));
    budget
        .read(element, || element.attribute(&attr))?
        .downcast::<AXUIElement>()
}
fn precise_contents(area: &AXUIElement, budget: &mut NativeAxReadBudget) -> Vec<AXUIElement> {
    let attr = AXAttribute::<CFType>::new(&CFString::from_static_string("AXContents"));
    budget
        .read(area, || area.attribute(&attr))
        .and_then(|v| v.downcast::<CFArray>())
        .map(|values| unsafe { CFArray::<CFType>::wrap_under_get_rule(values.as_concrete_TypeRef()) })
        .map(|values| {
            values
                .iter()
                .take(200)
                .filter_map(|v| v.downcast::<AXUIElement>())
                .collect()
        })
        .unwrap_or_default()
}
fn precise_geometry(area: &AXUIElement, pid: i32, legacy: bool) -> Option<PreciseGeometry> {
    let mut budget = NativeAxReadBudget::successor(Instant::now() + Duration::from_millis(700));
    budget.per_read = Duration::from_millis(100);
    let frame = frame_budgeted(area, &mut budget)?;
    let mut visible = frame;
    let names = budget
        .read(area, || area.attribute_names())
        .map(|names| names.iter().map(|v| v.to_string()).collect::<Vec<_>>())
        .unwrap_or_default();
    let mut source = "unavailable";
    let mut content = if names.iter().any(|name| name == "AXContentSize") {
        ax_size_budgeted(area, "AXContentSize", &mut budget).filter(|size| {
            size.width.is_finite()
                && size.height.is_finite()
                && size.width >= 0.0
                && size.height >= 0.0
        })
    } else {
        None
    };
    if content.is_some() {
        source = "AXContentSize";
    } else {
        let contents = precise_contents(area, &mut budget);
        if contents.len() == 1
            && let Some(document) = frame_budgeted(&contents[0], &mut budget)
                && (document.width > frame.width || document.height > frame.height) {
                    content = Some(CGSize::new(document.width, document.height));
                    source = "AXContents";
                }
    }
    let vertical = precise_element_attr(area, kAXVerticalScrollBarAttribute, &mut budget);
    let horizontal = precise_element_attr(area, kAXHorizontalScrollBarAttribute, &mut budget);
    let vertical_bar = vertical
        .as_ref()
        .and_then(|bar| frame_budgeted(bar, &mut budget))
        .filter(|bar| bar.width > 0.0 && bar.width < 40.0);
    let horizontal_bar = horizontal
        .as_ref()
        .and_then(|bar| frame_budgeted(bar, &mut budget))
        .filter(|bar| bar.height > 0.0 && bar.height < 40.0);
    if legacy {
        if let Some(bar) = vertical_bar {
            visible.width = (visible.width - bar.width).max(0.0);
            if bar.x + bar.width / 2.0 < frame.x + frame.width / 2.0 {
                visible.x += bar.width;
            }
        }
        if let Some(bar) = horizontal_bar {
            visible.height = (visible.height - bar.height).max(0.0);
        }
    }
    let measured = PRECISE_MEASURED
        .get_or_init(|| Mutex::new(HashMap::new()))
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    let measured = measured
        .get(&(pid, unsafe { CFHash(area.as_CFTypeRef()) } as u64))
        .filter(|m| {
            m.at.elapsed() < Duration::from_secs(60)
                && (m.visible.0 - visible.width).abs() < 0.5
                && (m.visible.1 - visible.height).abs() < 0.5
        });
    if content.is_none() && measured.is_some_and(|m| m.vertical.is_some() || m.horizontal.is_some())
    {
        source = "measured_from_scroll";
    }
    let mut axis = |bar: Option<AXUIElement>, vertical: bool| {
        let value = bar
            .as_ref()
            .and_then(|bar| budget.read(bar, || bar.value()))
            .and_then(|v| v.downcast::<CFNumber>())
            .and_then(|v| v.to_f64())
            .filter(|v| v.is_finite() && (0.0..=1.0).contains(v));
        let settable = bar.as_ref().is_some_and(|bar| {
            budget
                .read(bar, || bar.is_settable(&AXAttribute::value()))
                .unwrap_or(false)
        });
        PreciseAxis {
            bar,
            value,
            settable,
            content: content
                .map(|size| if vertical { size.height } else { size.width })
                .or_else(|| {
                    measured.and_then(|m| if vertical { m.vertical } else { m.horizontal })
                }),
            visible: if vertical {
                visible.height
            } else {
                visible.width
            },
            gutter: if vertical {
                horizontal_bar.map_or(0.0, |bar| bar.height)
            } else {
                vertical_bar.map_or(0.0, |bar| bar.width)
            },
        }
    };
    let vertical = axis(vertical, true);
    let horizontal = axis(horizontal, false);
    if budget.exhausted() {
        return None;
    }
    Some(PreciseGeometry {
        frame,
        visible,
        vertical,
        horizontal,
        source,
    })
}
fn precise_content_frames(area: &AXUIElement) -> Vec<(AXUIElement, ElementFrame)> {
    let mut budget = NativeAxReadBudget::successor(Instant::now() + Duration::from_millis(700));
    budget.per_read = Duration::from_millis(100);
    precise_contents(area, &mut budget)
        .into_iter()
        .filter_map(|item| frame_budgeted(&item, &mut budget).map(|frame| (item, frame)))
        .collect()
}
fn precise_measure(
    area: &AXUIElement,
    pid: i32,
    before: &PreciseGeometry,
    frames: &[(AXUIElement, ElementFrame)],
    after: &PreciseGeometry,
) {
    let now = precise_content_frames(area);
    let pairs = frames
        .iter()
        .filter_map(|(old, frame)| {
            now.iter()
                .find(|(item, _)| same_ax_element(item, old))
                .map(|(_, new)| (*frame, *new))
        })
        .collect::<Vec<_>>();
    let agreed = |vertical: bool| -> Option<f64> {
        let distances = pairs
            .iter()
            .map(|(a, b)| if vertical { a.y - b.y } else { a.x - b.x })
            .filter(|v| v.is_finite())
            .collect::<Vec<_>>();
        distances
            .iter()
            .find(|candidate| {
                distances
                    .iter()
                    .filter(|value| (**value - **candidate).abs() <= 0.5)
                    .count()
                    >= 2
            })
            .copied()
    };
    let length = |axis0: &PreciseAxis, axis1: &PreciseAxis, vertical: bool| -> Option<f64> {
        if axis0.content.is_some() {
            return axis0.content;
        }
        let delta = axis1.value? - axis0.value?;
        if delta.abs() < 0.02 {
            return None;
        }
        let range = agreed(vertical)? / delta;
        (range > 0.0).then_some(range + axis0.visible)
    };
    // The distance the content actually moved proves the viewport length, and so the style. One
    // point of frame rounding grows by 1/|delta|, so a move too small to tell a gutter from
    // rounding proves nothing and the prior answer stands.
    let style = |axis0: &PreciseAxis, axis1: &PreciseAxis, vertical: bool| -> Option<bool> {
        let delta = axis1.value? - axis0.value?;
        if axis0.gutter < 2.0 || delta.abs() < 0.02 || delta.abs().recip() >= axis0.gutter / 2.0 {
            return None;
        }
        let viewport = axis0.content? - agreed(vertical)? / delta;
        let full = if vertical {
            before.frame.height
        } else {
            before.frame.width
        };
        if (viewport - (full - axis0.gutter)).abs() < axis0.gutter / 2.0 {
            Some(true)
        } else if (viewport - full).abs() < axis0.gutter / 2.0 {
            Some(false)
        } else {
            None
        }
    };
    let legacy = match (
        style(&before.vertical, &after.vertical, true),
        style(&before.horizontal, &after.horizontal, false),
    ) {
        (Some(first), Some(second)) if first != second => None,
        (first, second) => first.or(second),
    };
    let vertical = length(&before.vertical, &after.vertical, true);
    let horizontal = length(&before.horizontal, &after.horizontal, false);
    let mut cache = PRECISE_MEASURED
        .get_or_init(|| Mutex::new(HashMap::new()))
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    cache.retain(|_, m| m.at.elapsed() < Duration::from_secs(60));
    if cache.len() >= 128 {
        cache.clear();
    }
    let key = (pid, unsafe { CFHash(area.as_CFTypeRef()) } as u64);
    let legacy = legacy.or_else(|| cache.get(&key).and_then(|m| m.legacy));
    cache.insert(
        key,
        PreciseMeasured {
            vertical,
            horizontal,
            visible: (before.visible.width, before.visible.height),
            legacy,
            at: Instant::now(),
        },
    );
}
fn precise_visible(rect: ElementFrame, area: ElementFrame) -> bool {
    let horizontal = rect.x >= area.x - 1.0 && rect.x + rect.width <= area.x + area.width + 1.0;
    horizontal
        && ((rect.y >= area.y - 1.0 && rect.y + rect.height <= area.y + area.height + 1.0)
            || (rect.height > area.height
                && rect.y <= area.y + 1.0
                && rect.y + rect.height >= area.y + area.height - 1.0))
}
fn precise_settle<C: FnOnce() -> Result<(), EngineError>, K: FnMut() -> Result<(), EngineError>>(
    area: &AXUIElement,
    pid: i32,
    legacy: bool,
    before: &PreciseGeometry,
    watch: Option<&AXUIElement>,
    dispatch: &mut PreciseDispatch<C, K>,
) -> Result<PreciseGeometry, EngineError> {
    let deadline = Instant::now() + Duration::from_millis(900);
    let mut last = precise_geometry(area, pid, legacy).ok_or_else(|| {
        ax_primitive_error(
            "scroll_geometry_unavailable",
            "Scroll geometry became unreadable after dispatch.",
            dispatch.dispatched,
        )
    })?;
    let mut last_frame = watch.and_then(frame);
    let initial_frame = last_frame;
    let mut quiet = Instant::now();
    loop {
        dispatch.check()?;
        let changed = before.changed(&last) || !same_frame(initial_frame, last_frame);
        if (changed && quiet.elapsed() >= Duration::from_millis(90))
            || (!changed && quiet.elapsed() >= Duration::from_millis(300))
            || Instant::now() >= deadline
        {
            return Ok(last);
        }
        std::thread::sleep(Duration::from_millis(30));
        let next = precise_geometry(area, pid, legacy).ok_or_else(|| {
            ax_primitive_error(
                "scroll_geometry_unavailable",
                "Scroll geometry became unreadable after dispatch.",
                dispatch.dispatched,
            )
        })?;
        let next_frame = watch.and_then(frame);
        if next.changed(&last) || !same_frame(next_frame, last_frame) {
            quiet = Instant::now();
        }
        last = next;
        last_frame = next_frame;
    }
}
