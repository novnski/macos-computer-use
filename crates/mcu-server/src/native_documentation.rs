//! One finite documentation registry. All entrypoints are static, read-only and bounded.
mod bootstrap;
mod browser_topics;
mod native_topics;
mod service_topics;

use mcu_js::JsError;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::sync::OnceLock;

const BOOTSTRAP_LIMIT: usize = 6_000;
const TOPIC_LIMIT: usize = 8_000;
const PAGE_LIMIT: usize = 16_000;

pub(super) struct Topic {
    id: &'static str,
    summary: &'static str,
    methods: &'static str,
    text: &'static str,
}

impl Topic {
    fn render(&self) -> String {
        format!("{}\nCallable inventory: {}\n", self.text, self.methods)
    }
}

const BOOTSTRAP: Topic = Topic {
    id: "bootstrap",
    summary: "Initialization, one ordinary action and mandatory safety/lifecycle rules",
    methods: "cua.getState cua.initialize cua.getApp cua.help cua.rewriteDocumentation",
    text: bootstrap::TEXT,
};
const TOPICS: &[&Topic] = &[
    &BOOTSTRAP,
    &native_topics::NATIVE,
    &native_topics::IMAGES,
    &browser_topics::BROWSER,
    &browser_topics::PLAYWRIGHT,
    &browser_topics::SERVICES,
    &service_topics::WAITS,
    &service_topics::SYSTEM,
    &service_topics::WORKFLOWS,
    &service_topics::SCRIPTS,
    &service_topics::RUNTIME,
];

fn version() -> &'static str {
    static VERSION: OnceLock<String> = OnceLock::new();
    VERSION.get_or_init(|| {
        let mut hash = Sha256::new();
        hash.update(b"mcu-documentation-registry-v1\0");
        for topic in TOPICS {
            let rendered = topic.render();
            for field in [topic.id, topic.summary, topic.methods, rendered.as_str()] {
                hash.update((field.len() as u64).to_le_bytes());
                hash.update(field.as_bytes());
            }
        }
        format!("{:x}", hash.finalize())
    })
}

fn invalid(message: impl Into<String>) -> JsError {
    JsError::new("invalid_input", message)
}

fn envelope(topic: &str, text: String) -> Value {
    json!({"kind":"documentation", "topic":topic, "version":version(), "text":text})
}

fn validate() -> Result<(), JsError> {
    let mut seen = std::collections::HashSet::new();
    for topic in TOPICS {
        let limit = if topic.id == "bootstrap" {
            BOOTSTRAP_LIMIT
        } else {
            TOPIC_LIMIT
        };
        if topic.render().len() > limit || !seen.insert(topic.id) {
            return Err(JsError::new(
                "documentation_invalid",
                "topic exceeds its budget or duplicates an ID",
            ));
        }
    }
    Ok(())
}

fn footer(index: usize) -> String {
    if index + 1 == TOPICS.len() {
        "\nEnd of full guide.\n".to_owned()
    } else {
        let cursor = json!({"after":TOPICS[index].id, "version":version()});
        format!("\nContinue: await cua.rewriteDocumentation({cursor});\n")
    }
}

fn page(after: Option<&str>) -> Result<Value, JsError> {
    let start = if let Some(id) = after {
        TOPICS
            .iter()
            .position(|topic| topic.id == id)
            .filter(|index| index + 1 < TOPICS.len())
            .map(|index| index + 1)
            .ok_or_else(|| {
                invalid("invalid documentation continuation; restart cua.rewriteDocumentation()")
            })?
    } else {
        0
    };
    let mut text = format!("Computer Use full guide (registry {})\n\n", version());
    let mut end = start;
    for (index, topic) in TOPICS.iter().enumerate().skip(start) {
        let rendered = topic.render();
        if text.len() + rendered.len() + 1 + footer(index).len() > PAGE_LIMIT {
            break;
        }
        text.push_str(&rendered);
        text.push('\n');
        end = index + 1;
    }
    if end == start {
        return Err(JsError::new(
            "documentation_invalid",
            "a complete topic cannot fit a recovery page",
        ));
    }
    text.push_str(&footer(end - 1));
    let mut result = envelope("guide", text);
    result["next"] = if end < TOPICS.len() {
        json!({"after":TOPICS[end - 1].id,"version":version()})
    } else {
        Value::Null
    };
    Ok(result)
}

/// Called before app-content marking or any engine/browser dispatch.
pub fn request(method: &str, args: Value) -> Result<Value, JsError> {
    validate()?;
    let args = args
        .as_array()
        .filter(|args| args.len() <= 1)
        .ok_or_else(|| invalid("documentation expects at most one argument"))?;
    if method == "cua.help" {
        if args.is_empty() {
            let mut text = "Computer Use help topics\n".to_owned();
            for topic in TOPICS {
                text.push_str(&format!(
                    "await cua.help(\"{}\") — {}\n",
                    topic.id, topic.summary
                ));
            }
            text.push_str("Full recovery: await cua.rewriteDocumentation(); follow its versioned continuation.\n");
            return Ok(envelope("index", text));
        }
        let id = args[0]
            .as_str()
            .ok_or_else(|| invalid("help topic must be a string"))?;
        let topic = TOPICS.iter().find(|topic| topic.id == id).ok_or_else(|| {
            JsError::new(
                "unknown_help_topic",
                format!(
                    "unknown help topic; available: {}",
                    TOPICS
                        .iter()
                        .map(|topic| topic.id)
                        .collect::<Vec<_>>()
                        .join(", ")
                ),
            )
        })?;
        return Ok(envelope(topic.id, topic.render()));
    }
    if method != "cua.rewriteDocumentation" {
        return Err(invalid("unknown documentation entrypoint"));
    }
    let Some(input) = args.first() else {
        return page(None);
    };
    let input = input
        .as_object()
        .ok_or_else(|| invalid("recovery options must be an object"))?;
    if input.keys().any(|key| key != "after" && key != "version") {
        return Err(invalid("unsupported recovery option"));
    }
    if input.is_empty() {
        return page(None);
    }
    let after = input
        .get("after")
        .and_then(Value::as_str)
        .ok_or_else(|| invalid("continuation requires after and registry version"))?;
    let supplied = input
        .get("version")
        .and_then(Value::as_str)
        .ok_or_else(|| invalid("continuation requires after and registry version"))?;
    if supplied != version() {
        return Err(JsError::new(
            "stale_documentation",
            "registry changed; restart cua.rewriteDocumentation()",
        ));
    }
    page(Some(after))
}

/// Catalog reporting only: no evaluator, worker, app or permission work.
pub fn manifest() -> Result<Value, JsError> {
    validate()?;
    let mut pages = Vec::new();
    let mut after: Option<String> = None;
    loop {
        let result = page(after.as_deref())?;
        pages.push(result.clone());
        after = result["next"]["after"].as_str().map(str::to_owned);
        if after.is_none() {
            break;
        }
    }
    Ok(json!({"schemaVersion":1,"registryVersion":version(),
        "bootstrapLimit":BOOTSTRAP_LIMIT,"topicLimit":TOPIC_LIMIT,"pageLimit":PAGE_LIMIT,
        "cellTextLimit":mcu_js::TEXT_LIMIT,
        "topics":TOPICS.iter().map(|topic| json!({"id":topic.id,"summary":topic.summary,
            "methods":topic.methods.split_whitespace().collect::<Vec<_>>(),
            "text":topic.render(),"bytes":topic.render().len()})).collect::<Vec<_>>(),
        "pages":pages}))
}
