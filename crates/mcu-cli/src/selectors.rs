//! Target resolution and element/window selection shared by direct commands and waits.
use crate::{Failure, Result, arguments::Arguments, runtime::Worker};
use mcu_engine::{
    AppTarget, EngineRequest, EngineResponse, Observation, ObserveOptions, ObservedElement,
    ObservedWindow,
};
use serde_json::json;

pub fn target(app: &str) -> AppTarget {
    app.parse::<i32>().ok().filter(|pid| *pid > 0).map_or_else(
        || AppTarget::Query { query: app.into() },
        |pid| AppTarget::Pid { pid },
    )
}
pub(crate) fn role_name(role: &str) -> String {
    if role.starts_with("AX") {
        role.into()
    } else {
        format!(
            "AX{}{}",
            role.chars().next().unwrap_or(' ').to_uppercase(),
            role.chars().skip(1).collect::<String>()
        )
    }
}
pub fn observe(worker: &Worker, app: &str, args: &Arguments) -> Result<Observation> {
    match worker.request(
        EngineRequest::Observe(ObserveOptions::bounded(
            target(app),
            args.number("limit")? as usize,
            args.number("depth")? as usize,
        )),
        false,
    )? {
        EngineResponse::Observe(value) => Ok(value),
        _ => Err(Failure::new(
            "worker_protocol_error",
            "Worker returned the wrong observation response",
            1,
        )),
    }
}
pub fn matches(element: &ObservedElement, args: &Arguments) -> bool {
    let same = |actual: Option<&str>, wanted: Option<&str>| {
        wanted.is_none_or(|wanted| {
            actual.is_some_and(|actual| {
                if args.flag("exact") {
                    actual == wanted
                } else {
                    actual.contains(wanted)
                }
            })
        })
    };
    if let Some(role) = args.text("role") {
        let normalized = role_name(role);
        if element.role.as_deref() != Some(normalized.as_str()) {
            return false;
        }
    }
    same(element.title.as_deref(), args.text("title"))
        && same(element.description.as_deref(), args.text("description"))
        && (args.text("value").is_none()
            || (!element.secure && same(element.value.as_deref(), args.text("value"))))
        && (args.text("label").is_none()
            || same(element.title.as_deref(), args.text("label"))
            || same(element.description.as_deref(), args.text("label")))
}
pub fn window_root<'a>(
    observation: &'a Observation,
    window: &ObservedWindow,
) -> Result<&'a ObservedElement> {
    let roots: Vec<_> = observation
        .elements
        .iter()
        .filter(|element| {
            matches!(element.role.as_deref(), Some("AXWindow" | "AXSheet"))
                && element.frame.is_some()
        })
        .collect();
    let titled: Vec<_> = roots
        .iter()
        .copied()
        .filter(|element| {
            !window.title.is_empty() && element.title.as_deref() == Some(window.title.as_str())
        })
        .collect();
    if titled.len() == 1 {
        return Ok(titled[0]);
    }
    if titled.is_empty() && roots.len() == 1 && observation.windows.len() == 1 {
        return Ok(roots[0]);
    }
    Err(Failure::new(
        if titled.len() > 1 {
            "ambiguous_window"
        } else {
            "window_not_observed"
        },
        "Cannot bind the requested window to one observed AX window. Increase --limit/--depth or use a uniquely titled window; nothing was dispatched.",
        1,
    ))
}
pub(super) fn selected<'a>(
    observation: &'a Observation,
    args: &Arguments,
) -> Result<&'a ObservedElement> {
    if args.flag("element") {
        return Err(Failure::usage(
            "--element IDs belong to a single connection; select attributes instead",
        ));
    }
    let has_selector = args.has_selector();
    if !has_selector && args.command != "scroll" {
        return Err(Failure::usage(
            "Select a target with --role/--title/--label/--description/--value",
        ));
    }
    let found: Vec<_> = observation
        .elements
        .iter()
        .filter(|element| {
            if has_selector {
                matches(element, args)
            } else {
                element.role.as_deref() == Some("AXScrollArea")
            }
        })
        .collect();
    if args.text("nth").is_some() {
        let nth = args.number("nth")? as usize;
        return found.get(nth - 1).copied().ok_or_else(|| {
            Failure::new(
                "element_not_found",
                "--nth exceeds the number of matches; nothing was dispatched",
                1,
            )
        });
    }
    if found.len() > 1 {
        let mut error = Failure::new(
            "ambiguous_element",
            format!(
                "{} elements match; narrow the selector or pass --nth. Nothing was dispatched.",
                found.len()
            ),
            1,
        );
        error.details = Some(Box::new(
            json!({"candidates":found.iter().take(10).enumerate().map(|(i,e)|json!({"nth":i+1,"element":format!("{} {}",e.role.as_deref().unwrap_or(""),e.title.as_deref().unwrap_or("")),"bounds":e.frame})).collect::<Vec<_>>()}),
        ));
        return Err(error);
    }
    found.first().copied().ok_or_else(|| {
        Failure::new(
            "element_not_found",
            "No element matches; nothing was dispatched",
            1,
        )
    })
}
