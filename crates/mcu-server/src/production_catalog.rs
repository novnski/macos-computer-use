//! Versioned public catalog captured from the owning TypeScript SDK registrations.
//! Runtime dispatch remains Rust-owned; these are data, not a compatibility process.
use rmcp::model::Tool;
use serde_json::Value;

/// The published default. The JS runtime and every other tool outside this list are parked
/// (docs/CUT-LIST-DRAFT.md): they stay reachable under `full` for their own suites only.
pub const CORE: &[&str] = &[
    "turn_ended",
    "macos_list_apps",
    "macos_start_app",
    "macos_activate_app",
    "macos_observe",
    "macos_find",
    "macos_screenshot",
    "macos_zoom",
    "macos_click",
    "macos_type_text",
    "macos_press_key",
    "macos_scroll",
    "macos_drag",
    "macos_menu",
    "macos_wait",
    "macos_batch",
];

pub struct Catalog {
    tools: Vec<Tool>,
    all_tools: Vec<Tool>,
    full_profile: bool,
}

impl Catalog {
    pub fn from_env() -> Result<Self, String> {
        let profile =
            std::env::var("MACOS_COMPUTER_USE_TOOL_PROFILE").unwrap_or_else(|_| "core".into());
        if !["core", "full", "js-only", ""].contains(&profile.as_str()) {
            return Err("MACOS_COMPUTER_USE_TOOL_PROFILE must be core, full or js-only".into());
        }
        let mut tools = Vec::new();
        for (index, source) in [
            include_str!("catalog-1.json"),
            include_str!("catalog-2.json"),
            include_str!("catalog-3.json"),
            include_str!("catalog-4.json"),
            include_str!("catalog-native-secondary.json"),
            include_str!("catalog-5.json"),
            include_str!("catalog-6.json"),
            include_str!("catalog-7.json"),
        ]
        .into_iter()
        .enumerate()
        {
            let mut chunk: Vec<Tool> =
                serde_json::from_str(source).map_err(|error| error.to_string())?;
            if index == 2 {
                let set_value: Tool =
                    serde_json::from_str(include_str!("set-value-tool.generated.json"))
                        .map_err(|error| error.to_string())?;
                chunk.insert(5, set_value);
            }
            tools.extend(chunk);
        }
        let all_tools = tools.clone();
        tools.retain(|tool| match profile.as_str() {
            "core" | "" => CORE.contains(&tool.name.as_ref()),
            "js-only" => ["js", "js_reset", "turn_ended"].contains(&tool.name.as_ref()),
            _ => true,
        });
        Ok(Self {
            tools,
            all_tools,
            full_profile: profile == "full",
        })
    }

    pub fn tool(&self, name: &str) -> Option<Tool> {
        self.tools.iter().find(|tool| tool.name == name).cloned()
    }

    /// A migration probe reaches a retained public tool only when its launch explicitly chose the
    /// full profile. Its `mcu_rust_*` routes and default surface are otherwise unchanged.
    pub fn probe_public_tool(&self, name: &str) -> bool {
        self.full_profile && self.tools.iter().any(|tool| tool.name == name)
    }

    pub fn list(&self, single_form: bool) -> Vec<Tool> {
        self.tools
            .iter()
            .filter(|tool| {
                mcu_engine::AGENT_DESK_RELEASE_AVAILABLE || tool.name != "macos_agent_desk"
            })
            .cloned()
            .map(|mut tool| {
                if single_form {
                    tool.output_schema = None;
                }
                tool
            })
            .collect()
    }

    pub fn normalize(&self, name: &str, args: Value) -> Result<Value, String> {
        let tool = self
            .all_tools
            .iter()
            .find(|tool| tool.name == name)
            .ok_or_else(|| format!("unknown tool: {name}"))?;
        super::production_validation::normalize(args, &Value::Object((*tool.input_schema).clone()))
    }
}
