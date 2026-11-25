/// The published native toolset for the default profile.
const CORE: &[&str] = &[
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
    pub fn publishes(self, name: &str) -> bool {
        match self {
            Self::Core => CORE.contains(&name),
            Self::Full => true,
        }
    }
}
