//! Render the guest shell line that bounds one suite, and the deadline it carries.
//! This is text only. A suite name, command or prefix is never run, expanded or
//! opened here, and the host can render every line before the guest boots.
use super::suite_timeout;
use anyhow::{Context, Result, bail};
use serde::Deserialize;
use serde_json::json;
use std::io::Write;

const USAGE: &str = "usage: mcu-dev suite-command render <suite> '<shell command>' ['<outer-shell prefix>'] | seconds <suite> | registry";
const SUPERVISOR: &str = "./dist/mcu-dev suite-timeout";

// Registry rows are [suite name, guest command, optional ordinary-matrix exclusion].
#[derive(Deserialize)]
struct Row(String, String, #[serde(default)] Option<String>);

#[derive(Deserialize)]
struct Registry {
    commands: Vec<Row>,
}

/// The deadline policy for one selection. It is read once, so every line rendered
/// from it carries a deadline the supervisor accepts under the same override.
pub(super) struct Deadlines {
    ordinary: u64,
    explicit: u64,
    rows: Vec<Row>,
}

// The suite and its command each become one single-quoted shell word.
fn quote(value: &str) -> String {
    format!("'{}'", value.replace('\'', r"'\''"))
}

impl Deadlines {
    pub(super) fn read() -> Result<Self> {
        // An invalid override refuses before anything else, as the supervisor does.
        let (ordinary, explicit) = suite_timeout::policy()?;
        let registry: Registry =
            serde_json::from_slice(include_bytes!("../../../scripts/vm-suites.json"))
                .context("invalid VM suite registry")?;
        Ok(Self {
            ordinary,
            explicit,
            rows: registry.commands,
        })
    }

    // Only a row marked `explicit` is a long manual lane. Any other name, registered
    // or not, gets the ordinary deadline; an unknown name is not a rendering error.
    fn is_explicit(&self, name: &str) -> bool {
        self.rows
            .iter()
            .any(|Row(row, _, exclusion)| row == name && exclusion.as_deref() == Some("explicit"))
    }

    pub(super) fn seconds(&self, name: &str) -> u64 {
        if self.is_explicit(name) {
            self.explicit
        } else {
            self.ordinary
        }
    }

    /// The guest shell line for one suite. `prefix` holds outer-shell assignments
    /// the suite needs and is emitted exactly as given.
    pub(super) fn bounded(&self, name: &str, command: &str, prefix: &str) -> String {
        format!(
            "{prefix}{SUPERVISOR} {} {} {}",
            self.seconds(name),
            quote(name),
            quote(command)
        )
    }
}

/// Every argument after the verb is a literal, including one that looks like an option.
pub(super) fn run(args: &[String]) -> Result<()> {
    let Some((verb, rest)) = args.split_first() else {
        bail!(USAGE);
    };
    let text = match (verb.as_str(), rest) {
        ("render", [name, command]) => Deadlines::read()?.bounded(name, command, ""),
        ("render", [name, command, prefix]) => Deadlines::read()?.bounded(name, command, prefix),
        ("seconds", [name]) => Deadlines::read()?.seconds(name).to_string(),
        ("registry", []) => {
            let deadlines = Deadlines::read()?;
            let rows: Vec<_> = deadlines
                .rows
                .iter()
                .map(|Row(name, command, _)| {
                    json!({
                        "name": name,
                        "command": command,
                        "explicit": deadlines.is_explicit(name),
                        "seconds": deadlines.seconds(name),
                        "line": deadlines.bounded(name, command, ""),
                    })
                })
                .collect();
            serde_json::to_string(&rows)?
        }
        _ => bail!(USAGE),
    };
    // Written once, after every refusal: a failed invocation leaves stdout empty.
    let mut out = std::io::stdout().lock();
    out.write_all(text.as_bytes())?;
    out.write_all(b"\n")?;
    Ok(())
}
