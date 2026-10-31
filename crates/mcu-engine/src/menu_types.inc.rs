#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MenuListOptions {
    pub target: AppTarget,
    pub menu: Option<String>,
    pub depth: usize,
    pub limit: usize,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MenuInvokeOptions {
    pub target: AppTarget,
    pub path: Vec<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MenuRow {
    pub path: Vec<String>,
    pub title: String,
    pub depth: usize,
    pub enabled: bool,
    pub shortcut: Option<String>,
    pub checked: bool,
    pub has_submenu: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MenuListing {
    #[serde(default,skip_serializing_if="Vec::is_empty")]
    pub focus_guard_events:Vec<serde_json::Value>,
    pub app: RunningApplication,
    pub items: Vec<MenuRow>,
    pub background: bool,
    pub truncated: bool,
}
