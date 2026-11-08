// Accessibility actions bypass AppKit modality, so an action on a window that an app-modal
// window or a sheet blocks would be delivered silently. Refuse it before dispatch with
// `blocked_by_modal` (docs/features/blockers.md, failure modes 14 and 15). The gate reads only
// the target app's own windows (AXModal, frames and sheet children) within a short budget; the
// blocker itself and other, unblocked windows stay actionable.
const MODAL_GATE_BUDGET: Duration = Duration::from_millis(400);

#[derive(Default)]
struct ModalGate {
    /// The app's AXModal windows: window id (when known) and frame.
    modal: Vec<(Option<u32>, ElementFrame)>,
    /// Sheets: the parent window's id and frame, and the sheet's frame.
    sheets: Vec<(Option<u32>, ElementFrame, ElementFrame)>,
}

impl ModalGate {
    fn is_empty(&self) -> bool {
        self.modal.is_empty() && self.sheets.is_empty()
    }
    fn same(a: (Option<u32>, ElementFrame), b: (Option<u32>, ElementFrame)) -> bool {
        match (a.0, b.0) {
            (Some(left), Some(right)) => left == right,
            _ => {
                (a.1.x - b.1.x).abs() < 2.0
                    && (a.1.y - b.1.y).abs() < 2.0
                    && (a.1.width - b.1.width).abs() < 2.0
                    && (a.1.height - b.1.height).abs() < 2.0
            }
        }
    }
    fn outside_modal(&self, window: (Option<u32>, ElementFrame)) -> bool {
        !self.modal.is_empty() && !self.modal.iter().any(|modal| Self::same(*modal, window))
    }
    /// An element in `window` (unknown: None) is blocked by an app-modal window elsewhere, or by
    /// a sheet on its own window when the element is not inside that sheet.
    fn blocks_element(&self, window: Option<(Option<u32>, ElementFrame)>, in_sheet: bool) -> bool {
        let Some(window) = window else {
            return !self.modal.is_empty();
        };
        self.outside_modal(window)
            || !in_sheet
                && self
                    .sheets
                    .iter()
                    .any(|(id, frame, _)| Self::same((*id, *frame), window))
    }
    /// A point in `window` is blocked unless it is in the modal window itself, or inside the sheet
    /// of a window that has one.
    fn blocks_point(&self, window: (Option<u32>, ElementFrame), x: f64, y: f64) -> bool {
        self.outside_modal(window)
            || self.sheets.iter().any(|(id, frame, sheet)| {
                Self::same((*id, *frame), window)
                    && !(x >= sheet.x
                        && x <= sheet.x + sheet.width
                        && y >= sheet.y
                        && y <= sheet.y + sheet.height)
            })
    }
}

/// Unreadable windows are skipped: the gate only refuses on modality it actually read.
fn modal_gate(pid: i32) -> ModalGate {
    let mut gate = ModalGate::default();
    let root = AXUIElement::application(pid);
    if root.set_messaging_timeout(0.25).is_err() {
        return gate;
    }
    let Ok(windows) = root.windows() else {
        return gate;
    };
    let mut budget = NativeAxReadBudget::new(Instant::now() + MODAL_GATE_BUDGET);
    let modal_attribute = AXAttribute::<CFType>::new(&CFString::new("AXModal"));
    for window in windows.iter().take(64) {
        if budget.exhausted() {
            break;
        }
        let Some(frame) = frame_budgeted(&window, &mut budget) else {
            continue;
        };
        let id = topology_window_id(&window);
        if budget
            .read(&window, || window.attribute(&modal_attribute))
            .and_then(|value| value.downcast::<CFBoolean>())
            .is_some_and(bool::from)
        {
            gate.modal.push((id, frame));
        }
        let Some(children) = budget.read(&window, || window.children()) else {
            continue;
        };
        for child in children.iter().take(64) {
            if budget
                .read(&child, || child.role())
                .is_some_and(|role| role == "AXSheet")
                && let Some(sheet) = frame_budgeted(&child, &mut budget)
            {
                gate.sheets.push((id, frame, sheet));
            }
        }
    }
    gate
}

/// The live window frame that contains `element`, and whether a sheet lies between them.
fn modal_gate_window(
    rows: &[ObservedElement],
    element: &ObservedElement,
) -> (Option<ElementFrame>, bool) {
    let mut in_sheet = false;
    let mut row = Some(element);
    for _ in 0..64 {
        let Some(current) = row else {
            break;
        };
        match current.role.as_deref() {
            Some("AXSheet") => in_sheet = true,
            Some("AXWindow") => return (current.frame, in_sheet),
            _ => {}
        }
        row = current
            .parent_id
            .as_deref()
            .and_then(|id| rows.iter().find(|candidate| candidate.id == id));
    }
    (None, in_sheet)
}

/// The refusal names the blocking UI (kind, title, buttons) from a passive blocker read, so a
/// JavaScript string error carries it too. Nothing was sent and the observation stays usable.
fn blocked_by_modal(app: &RunningApplication) -> EngineError {
    let mut blockers = blocker_snapshot(
        Some(app.clone()),
        500,
        16,
        uuid::Uuid::new_v4().to_string(),
        super::DEFAULT_OBSERVATION_TTL,
        None,
    )
    .map(|snapshot| match snapshot.observation {
        Some(mut observation) => {
            let mut found = super::app_blockers(&observation);
            found.append(&mut observation.native_blockers);
            found
        }
        None => snapshot.blockers,
    })
    .unwrap_or_default();
    blockers.retain(|blocker| blocker.blocks_target);
    for blocker in &mut blockers {
        blocker.button_element_ids.clear();
    }
    let named = blockers.first().map_or_else(
        || "A modal window".to_string(),
        |blocker| {
            let mut text = blocker.kind.clone();
            if !blocker.title.is_empty() {
                text.push_str(&format!(" \"{}\"", blocker.title));
            }
            if !blocker.buttons.is_empty() {
                text.push_str(&format!(" (buttons: {})", blocker.buttons.join(", ")));
            }
            text
        },
    );
    EngineError::Structured {
        code: "blocked_by_modal".into(),
        message: format!(
            "{named} blocks this window of {}. Act on the blocker itself (macos_blockers lists it) or ask the user; nothing was sent.",
            app.name
        ),
        details: serde_json::json!({"blockers": blockers, "outcome": "refused", "replay": false}),
    }
}
