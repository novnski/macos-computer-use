//! Human CLI presentation only. JSON values, delivery evidence and error exits are unchanged.
use crate::arguments::Arguments;
use serde_json::Value;

pub fn format(args: &Arguments, value: &Value) -> String {
    if args.command == "doctor" {
        return doctor(value);
    }
    if args.command == "observe" && value["elements"].is_array() {
        return observation(value);
    }
    let action = matches!(
        args.command.as_str(),
        "click" | "set" | "type" | "key" | "scroll"
    ) || (args.command == "menu" && args.positional.len() > 1);
    if action && (value["dispatched"] == true || value["status"] == "dispatched") {
        return format!(
            "Dispatched {} for {}; not verified. Observe to confirm the effect.",
            args.command,
            args.positional
                .first()
                .map(String::as_str)
                .unwrap_or("the app")
        );
    }
    serde_json::to_string_pretty(value).unwrap_or_default()
}

fn quoted(value: &str, limit: usize) -> String {
    let bounded: String = value.chars().take(limit).collect();
    let bounded = if value.chars().count() > limit {
        format!("{bounded}…")
    } else {
        bounded
    };
    serde_json::to_string(&bounded).unwrap_or_default()
}

fn observation(value: &Value) -> String {
    let elements = value["elements"].as_array().expect("checked elements");
    let app = &value["app"];
    let mut lines = vec![format!(
        "{} ({}) pid {} · {} elements{}",
        app["name"].as_str().unwrap_or("app"),
        app["bundleId"].as_str().unwrap_or(""),
        app["pid"],
        elements.len(),
        if value["truncated"] == true {
            " · truncated"
        } else {
            ""
        }
    )];
    for element in elements {
        let depth = element["depth"]
            .as_u64()
            .unwrap_or(0)
            .min(32)
            .saturating_sub(1);
        let mut row = format!(
            "{}{}",
            "  ".repeat(depth as usize),
            element["role"].as_str().unwrap_or("AXUnknown")
        );
        if let Some(title) = element["title"].as_str().filter(|text| !text.is_empty()) {
            row.push_str(&format!(" {}", quoted(title, 200)));
        }
        if let Some(description) = element["description"]
            .as_str()
            .filter(|text| !text.is_empty())
            && element["title"].as_str() != Some(description)
        {
            row.push_str(&format!(" description={}", quoted(description, 200)));
        }
        if element["secure"] != true && !element["value"].is_null() {
            let text = element["value"]
                .as_str()
                .map(str::to_owned)
                .unwrap_or_else(|| element["value"].to_string());
            if !text.is_empty() {
                row.push_str(&format!(" value={}", quoted(&text, 80)));
            }
        }
        if element["focused"] == true {
            row.push_str(" focused");
        }
        if element["enabled"] == false {
            row.push_str(" disabled");
        }
        lines.push(row);
    }
    lines.join("\n")
}

fn doctor(value: &Value) -> String {
    let mut lines = Vec::new();
    for check in value["checks"].as_array().into_iter().flatten() {
        let mark = match check["status"].as_str().unwrap_or("unknown") {
            "ok" => "✓",
            "warn" => "!",
            "fail" => "✗",
            "skip" => "-",
            _ => "·",
        };
        let title = if check["id"] == "app" {
            "Worker app"
        } else {
            check["title"]
                .as_str()
                .or_else(|| check["id"].as_str())
                .unwrap_or("Check")
        };
        lines.push(format!(
            "{mark} {title:<20} {}",
            check["summary"].as_str().unwrap_or("")
        ));
    }
    lines.push(format!(
        "\nStatus: {} (exit {})",
        value["status"].as_str().unwrap_or("unknown"),
        value["exitCode"]
    ));
    lines.join("\n")
}
