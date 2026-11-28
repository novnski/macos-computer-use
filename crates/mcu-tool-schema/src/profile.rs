use serde::Deserialize;
use serde_json::{Map, Value};
use std::{collections::BTreeMap, sync::OnceLock};

/// Metadata advertised by the core profile. Full schemas still validate every call.
#[derive(Deserialize)]
pub struct CoreTool {
    pub description: String,
    #[serde(rename = "inputSchema")]
    pub input_schema: Map<String, Value>,
}

pub fn core_tools() -> Result<&'static BTreeMap<String, CoreTool>, &'static str> {
    #[derive(Deserialize)]
    struct Row {
        name: String,
        #[serde(flatten)]
        tool: CoreTool,
    }
    static TOOLS: OnceLock<Result<BTreeMap<String, CoreTool>, String>> = OnceLock::new();
    TOOLS
        .get_or_init(|| {
            let rows: Vec<Row> = serde_json::from_str(include_str!("catalog-core-slim.json"))
                .map_err(|error| error.to_string())?;
            let mut tools = BTreeMap::new();
            for row in rows {
                match tools.entry(row.name) {
                    std::collections::btree_map::Entry::Vacant(entry) => {
                        entry.insert(row.tool);
                    }
                    std::collections::btree_map::Entry::Occupied(entry) => {
                        return Err(format!("duplicate core tool {}", entry.key()));
                    }
                }
            }
            Ok(tools)
        })
        .as_ref()
        .map_err(String::as_str)
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ToolProfile {
    Core,
    Full,
}

impl std::str::FromStr for ToolProfile {
    type Err = &'static str;

    fn from_str(profile: &str) -> Result<Self, Self::Err> {
        match profile {
            "" | "core" => Ok(Self::Core),
            "full" => Ok(Self::Full),
            "js-only" => Err("js-only is unavailable; JavaScript execution has been removed"),
            _ => Err("MACOS_COMPUTER_USE_TOOL_PROFILE must be core or full"),
        }
    }
}

impl ToolProfile {
    /// Membership query for callers that only need a yes/no answer. If the embedded core
    /// catalog is invalid, no core tool is published. Catalog loaders use `core_tools`
    /// directly to report the diagnostic.
    pub fn publishes(self, name: &str) -> bool {
        match self {
            Self::Core => core_tools().is_ok_and(|tools| tools.contains_key(name)),
            Self::Full => true,
        }
    }
}
