//! Cheap accessibility quality over the already observed tree. Never performs native reads.
use crate::{ElementFrame, MarksResult, Observation, ObservedElement};
use std::collections::{HashMap, HashSet};
pub(crate) fn interactive(row: &ObservedElement) -> bool {
    matches!(
        row.role.as_deref(),
        Some(
            "AXButton"
                | "AXCheckBox"
                | "AXRadioButton"
                | "AXTextField"
                | "AXTextArea"
                | "AXComboBox"
                | "AXPopUpButton"
                | "AXLink"
                | "AXSlider"
                | "AXTab"
                | "AXRow"
                | "AXDisclosureTriangle"
                | "AXMenuItem"
                | "AXSearchField"
                | "AXColorWell"
                | "AXSwitch"
                | "AXToggle"
                | "AXDateField"
                | "AXStepper"
                | "AXIncrementor"
                | "AXMenuButton"
                | "AXMenuBarItem"
                | "AXSegmentedControl"
                | "AXTabGroup"
        )
    ) || row.actions.iter().any(|action| {
        matches!(
            action.as_str(),
            "AXPress" | "AXConfirm" | "AXIncrement" | "AXPick"
        )
    })
}
fn text(row: &ObservedElement) -> &str {
    [
        row.title.as_deref(),
        row.description.as_deref(),
        row.value.as_deref(),
        row.text.as_deref(),
    ]
    .into_iter()
    .flatten()
    .find(|value| !value.is_empty() && *value != "[REDACTED]")
    .unwrap_or_default()
}
fn text_row(row: &ObservedElement) -> bool {
    matches!(row.role.as_deref(), Some("AXStaticText" | "AXHeading")) && !text(row).is_empty()
}
fn contains(rect: ElementFrame, point: [f64; 2]) -> bool {
    point[0] >= rect.x
        && point[0] <= rect.x + rect.width
        && point[1] >= rect.y
        && point[1] <= rect.y + rect.height
}
fn center(rect: ElementFrame) -> [f64; 2] {
    [rect.x + rect.width / 2.0, rect.y + rect.height / 2.0]
}
pub(crate) fn report(observation: &Observation, marks: Option<&MarksResult>) -> serde_json::Value {
    let Some(window) = observation
        .elements
        .iter()
        .find(|row| row.role.as_deref() == Some("AXWindow"))
        .and_then(|row| {
            row.frame
                .filter(|frame| frame.width > 0.0 && frame.height > 0.0)
                .map(|frame| (row, frame))
        })
    else {
        return serde_json::json!({"level":if observation.truncated{"sparse"}else{"empty"},"route":"marks","nodes":0,"interactive":0,"labeled":0,"text":0,"coverage":0,"opaque":0,"reason":"The app exposes no window in the observed tree"});
    };
    let (window_row, window) = window;
    let by_id = observation
        .elements
        .iter()
        .map(|row| (row.id.as_str(), row))
        .collect::<HashMap<_, _>>();
    let mut ids = HashSet::new();
    ids.insert(window_row.id.as_str());
    let mut content = Vec::new();
    for row in &observation.elements {
        if row.role.as_deref() == Some("AXSheet") {
            continue;
        }
        if !row
            .parent_id
            .as_deref()
            .is_some_and(|parent| ids.contains(parent))
        {
            continue;
        }
        ids.insert(row.id.as_str());
        let chrome = row.frame.is_some_and(|frame| {
            frame.y >= window.y - 1.0
                && frame.y + frame.height <= window.y + 32.0
                && ((row.role.as_deref() == Some("AXButton")
                    && frame.width <= 24.0
                    && frame.height <= 24.0)
                    || (text_row(row) && frame.height <= 24.0))
        });
        if !chrome {
            content.push(row);
        }
    }
    let children =
        observation
            .elements
            .iter()
            .fold(HashMap::<&str, Vec<&str>>::new(), |mut values, row| {
                if let Some(parent) = row.parent_id.as_deref() {
                    values.entry(parent).or_default().push(row.id.as_str());
                }
                values
            });
    let mut readable = HashMap::new();
    for row in content.iter().rev() {
        let own = interactive(row)
            || text_row(row)
            || (row.role.as_deref() == Some("AXImage") && !text(row).is_empty());
        readable.insert(
            row.id.as_str(),
            own || children.get(row.id.as_str()).is_some_and(|children| {
                children
                    .iter()
                    .any(|child| readable.get(child) == Some(&true))
            }),
        );
    }
    let centers = content
        .iter()
        .filter(|row| interactive(row) || text_row(row))
        .filter_map(|row| row.frame.map(center))
        .collect::<Vec<_>>();
    let area = ElementFrame {
        x: window.x,
        y: window.y + 28.0,
        width: window.width,
        height: (window.height - 28.0).max(1.0),
    };
    let mut coverage = [false; 576];
    let mut opaque = 0.0f64;
    let mut opaque_bounds = None;
    let mut count = 0;
    let mut labeled = 0;
    let mut texts = 0;
    for row in &content {
        if interactive(row) {
            count += 1;
            if !text(row).is_empty()
                || children.get(row.id.as_str()).is_some_and(|children| {
                    children.iter().filter_map(|id| by_id.get(id)).any(|row| {
                        text_row(row)
                            || (row.role.as_deref() == Some("AXImage") && !text(row).is_empty())
                    })
                })
            {
                labeled += 1;
            }
        }
        if text_row(row) {
            texts += 1;
        }
        let Some(frame) = row
            .frame
            .and_then(|frame| crate::perception_state::clip(frame, window))
        else {
            continue;
        };
        let container = matches!(
            row.role.as_deref(),
            Some(
                "AXGroup"
                    | "AXScrollArea"
                    | "AXWebArea"
                    | "AXSplitGroup"
                    | "AXLayoutArea"
                    | "AXLayoutItem"
                    | "AXUnknown"
                    | "AXList"
                    | "AXOutline"
                    | "AXTable"
                    | "AXBrowser"
                    | "AXTabGroup"
                    | "AXToolbar"
                    | "AXSplitter"
                    | "AXRow"
                    | "AXColumn"
                    | "AXCell"
                    | "AXCollection"
                    | "AXGenericElement"
                    | "AXLandmarkMain"
                    | "AXDocument"
                    | "AXRadioGroup"
                    | "AXMatte"
            )
        );
        if container {
            if readable.get(row.id.as_str()) != Some(&true)
                && !centers.iter().any(|point| contains(frame, *point))
            {
                let share = frame.width * frame.height / (window.width * window.height).max(1.0);
                if share > opaque {
                    opaque = share;
                    opaque_bounds = Some(frame);
                }
            }
            continue;
        }
        if !interactive(row) && !text_row(row) && row.role.as_deref() != Some("AXImage") {
            continue;
        }
        for y in 0..24 {
            for x in 0..24 {
                let point = [
                    area.x + (x as f64 + 0.5) * area.width / 24.0,
                    area.y + (y as f64 + 0.5) * area.height / 24.0,
                ];
                if contains(frame, point) {
                    coverage[y * 24 + x] = true;
                }
            }
        }
    }
    let fraction = coverage.into_iter().filter(|covered| *covered).count() as f64 / 576.0;
    let (mut level, mut reason) = if count == 0 && texts == 0 {
        ("empty", "No controls or text below the window chrome")
    } else if labeled + texts < 3 {
        (
            "sparse",
            "Fewer than three labeled controls and text elements",
        )
    } else if opaque >= 0.4 {
        (
            "sparse",
            "A large observed element exposes no readable descendants",
        )
    } else if fraction < 0.05 {
        (
            "sparse",
            "Accessibility frames cover under five percent of content",
        )
    } else {
        ("rich", "Labeled controls and text describe the window")
    };
    if observation.truncated && level == "empty" {
        level = "sparse";
        reason = "The tree was truncated and may be richer than this prefix";
    }
    let mut result = serde_json::json!({"level":level,"route":if level=="rich"{"ax"}else{"marks"},"nodes":content.len(),"interactive":count,"labeled":labeled,"text":texts,"coverage":(fraction*100.0).round()/100.0,"opaque":(opaque*100.0).round()/100.0});
    if level != "rich" {
        result["reason"] = serde_json::json!(reason);
    }
    if opaque >= 0.2 {
        result["opaqueBounds"] = serde_json::json!(opaque_bounds);
    }
    if observation.truncated {
        result["truncated"] = serde_json::json!(true);
    }
    if let Some(marks) = marks {
        // Only an opaque region large enough to report (opaqueBounds) narrows the blind area;
        // a tiny unreadable group (for example inside a title-bar button) must not.
        let blind = opaque_bounds.filter(|_| opaque >= 0.2).unwrap_or(window);
        let found = marks
            .marks
            .iter()
            .filter(|mark| mark.element_id.is_none() && contains(blind, center(mark.bounds)))
            .count();
        result["route"] = serde_json::json!(if level == "rich" {
            "ax"
        } else if found >= 3 {
            "marks"
        } else {
            "pixels"
        });
        result["routeBasis"] = serde_json::json!("marks");
        result["marksWhereAXIsBlind"] = serde_json::json!(found);
    }
    result
}
