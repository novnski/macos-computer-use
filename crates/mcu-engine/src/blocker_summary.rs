//! Blocker summary over an already-read observation subtree (docs/features/blockers.md). Static
//! text and titled buttons come from outside content views; content containers (file lists,
//! tables, web areas) and every text input are never reported, so user data and secure values
//! stay out of a blocker. Content views are still scanned, without reporting, for the signals
//! that make the file-chooser allow-list fail closed. No Accessibility call is made here.
use crate::{ElementFrame, ObservedElement, RemoteOwner};
use std::collections::HashMap;

pub(crate) const CONTENT: &[&str] = &[
    "AXScrollArea",
    "AXOutline",
    "AXTable",
    "AXBrowser",
    "AXList",
    "AXRow",
    "AXCell",
    "AXColumn",
    "AXWebArea",
    "AXCollection",
    "AXMenu",
    "AXMenuBar",
];
pub(crate) const INPUTS: &[&str] = &["AXTextField", "AXTextArea", "AXComboBox"];
pub(crate) const WINDOW_CONTROLS: &[&str] = &[
    "AXCloseButton",
    "AXMinimizeButton",
    "AXZoomButton",
    "AXFullScreenButton",
    "AXToolbarButton",
];
const PANEL_SERVICE: &str = "com.apple.appkit.xpc.openAndSavePanelService";

pub(crate) type Children<'a> = HashMap<&'a str, Vec<&'a ObservedElement>>;

pub(crate) fn children(rows: &[ObservedElement]) -> Children<'_> {
    let mut map: Children<'_> = HashMap::new();
    for row in rows {
        if let Some(parent) = row.parent_id.as_deref() {
            map.entry(parent).or_default().push(row);
        }
    }
    map
}

#[derive(Default)]
pub(crate) struct Summary<'a> {
    pub texts: Vec<String>,
    pub buttons: Vec<&'a ObservedElement>,
    pub text_inputs: usize,
    pub content_views: usize,
    pub secure: bool,
    /// Every other process whose view the blocker hosts, in visit order.
    pub remote: Vec<&'a RemoteOwner>,
    /// Every button, titled or not, pop-up and menu buttons included (window controls excepted).
    pub button_count: usize,
    /// Buttons and text inside content views: never reported, only allow-list signals.
    pub content_buttons: usize,
    pub content_texts: Vec<String>,
    pub truncated: bool,
    pub content_truncated: bool,
    pub close: Option<&'a ObservedElement>,
}

pub(crate) fn summarize<'a>(
    root: &'a ObservedElement,
    title: &str,
    children: &Children<'a>,
) -> Summary<'a> {
    let mut summary = Summary::default();
    visit(&mut summary, root, 0, title, children);
    summary
}

fn kids<'a, 'b>(
    element: &ObservedElement,
    children: &'b Children<'a>,
) -> &'b [&'a ObservedElement] {
    children.get(element.id.as_str()).map_or(&[], Vec::as_slice)
}

fn visit<'a>(
    summary: &mut Summary<'a>,
    element: &'a ObservedElement,
    depth: usize,
    title: &str,
    children: &Children<'a>,
) {
    if depth > 10 {
        summary.truncated = true;
        return;
    }
    if let Some(owner) = &element.remote_owner {
        summary.remote.push(owner);
    }
    let role = element.role.as_deref().unwrap_or_default();
    let subrole = element.subrole.as_deref().unwrap_or_default();
    if subrole == "AXSecureTextField" {
        summary.secure = true;
        summary.text_inputs += 1;
        return;
    }
    if INPUTS.contains(&role) {
        summary.text_inputs += 1;
        return;
    }
    let rows = kids(element, children);
    if CONTENT.contains(&role) {
        summary.content_views += 1;
        for row in rows {
            scan(summary, row, depth + 1, children);
        }
        return;
    }
    if depth > 0 && role == "AXSheet" {
        return; // Reported as its own blocker.
    }
    match role {
        "AXStaticText" => {
            let text = element.value.as_deref().unwrap_or_default().trim();
            if !text.is_empty()
                && text != title
                && summary.texts.len() < 8
                && !summary.texts.iter().any(|known| known == text)
            {
                summary.texts.push(text.chars().take(300).collect());
            }
            return;
        }
        "AXButton" => {
            if subrole == "AXCloseButton" && element.enabled != Some(false) {
                summary.close.get_or_insert(element);
            }
            if !WINDOW_CONTROLS.contains(&subrole) {
                summary.button_count += 1;
                let titled = element
                    .title
                    .as_deref()
                    .is_some_and(|value| !value.trim().is_empty());
                if titled && summary.buttons.len() < 12 {
                    summary.buttons.push(element);
                }
            }
            return;
        }
        "AXPopUpButton" | "AXMenuButton" => {
            summary.button_count += 1;
            return;
        }
        _ => {}
    }
    if element.child_count > rows.len() {
        summary.truncated = true;
    }
    for row in rows {
        visit(summary, row, depth + 1, title, children);
    }
}

fn scan<'a>(
    summary: &mut Summary<'a>,
    element: &'a ObservedElement,
    depth: usize,
    children: &Children<'a>,
) {
    if depth > 14 {
        summary.content_truncated = true;
        return;
    }
    if let Some(owner) = &element.remote_owner {
        summary.remote.push(owner);
    }
    let role = element.role.as_deref().unwrap_or_default();
    if element.subrole.as_deref() == Some("AXSecureTextField") || element.secure {
        summary.secure = true;
        return;
    }
    if matches!(role, "AXButton" | "AXPopUpButton" | "AXMenuButton") {
        summary.content_buttons += 1;
        return;
    }
    if INPUTS.contains(&role) {
        return;
    }
    if role == "AXStaticText" {
        let text = element.value.as_deref().unwrap_or_default().trim();
        if !text.is_empty() && summary.content_texts.len() < 40 {
            summary.content_texts.push(text.chars().take(300).collect());
        }
        return;
    }
    let rows = kids(element, children);
    if element.child_count > rows.len() {
        summary.content_truncated = true;
    }
    for row in rows {
        scan(summary, row, depth + 1, children);
    }
}

/// An open or save panel: AppKit identifies its window exactly as "open-panel" or "save-panel",
/// or its view is hosted by the open and save panel service (within 60 rows, depth 4).
pub(crate) fn file_panel(element: &ObservedElement, children: &Children<'_>) -> bool {
    if element
        .identifier
        .as_deref()
        .is_some_and(|id| matches!(id, "open-panel" | "save-panel"))
    {
        return true;
    }
    let mut budget = 60_usize;
    let mut pending = vec![(element, 0_usize)];
    while let Some((row, depth)) = pending.pop() {
        if budget == 0 {
            return false;
        }
        budget -= 1;
        if depth > 0
            && row
                .remote_owner
                .as_ref()
                .and_then(|owner| owner.bundle_id.as_deref())
                .is_some_and(|bundle| bundle.starts_with(PANEL_SERVICE))
        {
            return true;
        }
        if depth < 4 {
            pending.extend(kids(row, children).iter().map(|child| (*child, depth + 1)));
        }
    }
    false
}

/// A System Settings sheet that belongs to a file chooser: the chooser itself, or its Go to
/// Folder sheet attached to it or drawn inside its frame. Everything else stays a protected
/// permission decision.
pub(crate) fn part_of_chooser(
    sheet: &ObservedElement,
    choosers: &[&ObservedElement],
    children: &Children<'_>,
) -> bool {
    if choosers.iter().any(|chooser| chooser.id == sheet.id) {
        return true;
    }
    let attached = sheet
        .parent_id
        .as_deref()
        .is_some_and(|parent| choosers.iter().any(|chooser| chooser.id == parent));
    let inside = sheet.frame.is_some_and(|frame| {
        choosers
            .iter()
            .filter_map(|chooser| chooser.frame)
            .any(|outer| contains(outer, frame))
    });
    (attached || inside) && go_to_folder(sheet, attached, children)
}

fn contains(outer: ElementFrame, inner: ElementFrame) -> bool {
    inner.x >= outer.x - 2.0
        && inner.y >= outer.y - 2.0
        && inner.x + inner.width <= outer.x + outer.width + 2.0
        && inner.y + inner.height <= outer.y + outer.height + 2.0
}

/// The Go to Folder sheet, by shape: an allow-list, because a wording deny-list let a restart
/// notice, a password prompt, other languages and image-only prompts through. Exactly one text
/// input and no secure one, a folder list without buttons, the whole sheet read, and every
/// remote view the panel service's. Either no titled button and at most one untitled control
/// (macOS 27, attached to its chooser), or a default and a cancel button among at most three
/// when the panel service draws it. Permission wording still vetoes it.
fn go_to_folder(sheet: &ObservedElement, attached: bool, children: &Children<'_>) -> bool {
    let title = sheet.title.as_deref().unwrap_or_default();
    let summary = summarize(sheet, title, children);
    if summary.truncated
        || summary.content_truncated
        || summary.secure
        || summary.text_inputs != 1
        || summary.content_views == 0
        || summary.content_buttons != 0
        || !summary.remote.iter().all(|owner| {
            owner
                .bundle_id
                .as_deref()
                .is_some_and(|bundle| bundle.starts_with(PANEL_SERVICE))
        })
    {
        return false;
    }
    let shape = if summary.buttons.is_empty() {
        attached && summary.button_count <= 1
    } else {
        !summary.remote.is_empty()
            && summary.button_count <= 3
            && sheet.default_button.is_some()
            && sheet.cancel_button.is_some()
            && sheet.default_button != sheet.cancel_button
    };
    let mut words = vec![title.to_string()];
    words.extend(summary.texts.iter().cloned());
    words.extend(
        summary
            .buttons
            .iter()
            .filter_map(|button| button.title.clone()),
    );
    words.extend(summary.content_texts.iter().cloned());
    shape && !permission_wording(&words.join("\n"))
}

pub(crate) fn permission_wording(text: &str) -> bool {
    let text = text.to_lowercase();
    [
        "would like to",
        "wants to",
        "access",
        "allow",
        "permission",
        "privacy",
    ]
    .iter()
    .any(|word| text.contains(word))
}

/// System Settings, plus bundles added only for tests; it can only add protection.
pub fn settings_bundle(bundle: Option<&str>) -> bool {
    let Some(bundle) = bundle else {
        return false;
    };
    bundle == "com.apple.systempreferences"
        || std::env::var("MACOS_COMPUTER_USE_EXTRA_SETTINGS_BUNDLE_IDS")
            .ok()
            .is_some_and(|value| {
                value
                    .split(',')
                    .map(str::trim)
                    .any(|candidate| !candidate.is_empty() && candidate == bundle)
            })
}
