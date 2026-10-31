use crate::{Failure, Result};
use std::collections::BTreeMap;

pub struct Arguments {
    pub command: String,
    pub positional: Vec<String>,
    pub options: BTreeMap<String, Vec<String>>,
}
impl Arguments {
    pub fn parse(raw: Vec<String>) -> Result<Self> {
        let mut iter = raw.into_iter();
        let command = iter.next().unwrap_or_else(|| "help".into());
        let (min, max, booleans, values): (usize, usize, &str, &str) = match command.as_str() {
            "help" => (0, 1, "", ""),
            "permissions" => (0, 0, "recheck-capture", ""),
            "apps" => (0, 0, "all", ""),
            "observe" => (1, 1, "menu-bar", "window limit depth"),
            "screenshot" => (1, 1, "force", "out window"),
            "click" => (
                1,
                1,
                "exact foreground",
                "role title description label value nth limit depth element x y button count summary",
            ),
            "set" => (
                2,
                2,
                "exact",
                "role title description label value nth limit depth element summary",
            ),
            "type" | "key" => (2, 2, "foreground", "summary"),
            "scroll" => (
                1,
                1,
                "exact foreground",
                "role title description label value nth limit depth element x y direction amount summary",
            ),
            "menu" => (1, 2, "", "menu depth limit summary"),
            "layout" => (0, 0, "", "limit"),
            "wait" => (
                0,
                2,
                "exact appears disappears enabled focused window-created window-closed terminated settle stable all",
                "role title description label value nth limit depth element type launched bundle quiet file condition timeout",
            ),
            "doctor" => (0, 0, "passive", ""),
            "install-client" => (1, 1, "dry-run gateway force", "name"),
            "install-skill" => (0, 1, "dry-run force", ""),
            "install-browser" => (0, 0, "all replace dry-run", "browser"),
            "install" => (0, 1, "restart", "destination"),
            "repair" => (0, 1, "restart", "destination"),
            "rollback" => (0, 0, "restart", "destination"),
            "uninstall" => (0, 0, "", "destination"),
            "gateway" => (0, 0, "status stop", ""),
            "stop" => (0, 0, "", "expected-instance"),
            "mcp" | "worker-stdio" | "browsers" | "version" | "restart" | "setup" | "status" => {
                (0, 0, "", "")
            }
            "worker-daemon" => (1, 1, "", ""),
            _ => return Err(Failure::usage(format!("Unknown command {command}"))),
        };
        let mut result = Self {
            command,
            positional: Vec::new(),
            options: BTreeMap::new(),
        };
        while let Some(token) = iter.next() {
            if token == "--" {
                result.positional.extend(iter);
                break;
            }
            let Some(option) = token.strip_prefix("--") else {
                result.positional.push(token);
                continue;
            };
            let (key, inline) = option
                .split_once('=')
                .map_or((option, None), |(k, v)| (k, Some(v)));
            if "json no-launch help"
                .split_whitespace()
                .chain(booleans.split_whitespace())
                .any(|name| name == key)
            {
                if inline.is_some() {
                    return Err(Failure::usage(format!("--{key} takes no value")));
                }
                result.options.insert(key.into(), Vec::new());
            } else if values.split_whitespace().any(|name| name == key) {
                let value = inline
                    .map(str::to_string)
                    .or_else(|| iter.next())
                    .ok_or_else(|| Failure::usage(format!("--{key} needs a value")))?;
                if key != "browser" && key != "condition" && result.options.contains_key(key) {
                    return Err(Failure::usage(format!("--{key} supplied twice")));
                }
                result.options.entry(key.into()).or_default().push(value);
            } else {
                return Err(Failure::usage(format!(
                    "Unknown option --{key} for {}",
                    result.command
                )));
            }
        }
        if !(min..=max).contains(&result.positional.len()) {
            return Err(Failure::usage(format!(
                "{} takes {min}–{max} arguments",
                result.command
            )));
        }
        Ok(result)
    }
    pub fn flag(&self, key: &str) -> bool {
        self.options.contains_key(key)
    }
    pub fn text(&self, key: &str) -> Option<&str> {
        self.options
            .get(key)
            .and_then(|values| values.first())
            .map(String::as_str)
    }
    pub fn integer(&self, key: &str, min: u64, max: u64, default: u64) -> Result<u64> {
        let Some(raw) = self.text(key) else {
            return Ok(default);
        };
        raw.parse::<u64>()
            .ok()
            .filter(|n| (min..=max).contains(n))
            .ok_or_else(|| {
                Failure::usage(format!("--{key} must be an integer from {min} to {max}"))
            })
    }
    pub fn choice<'a>(&'a self, key: &str, allowed: &[&str], default: &'a str) -> Result<&'a str> {
        let value = self.text(key).unwrap_or(default);
        if allowed.contains(&value) {
            Ok(value)
        } else {
            Err(Failure::usage(format!(
                "--{key} must be one of {}",
                allowed.join(", ")
            )))
        }
    }
}
