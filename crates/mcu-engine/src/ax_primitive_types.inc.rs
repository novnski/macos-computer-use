#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SecondaryActionOptions {
    pub observation_id: String,
    pub element_id: String,
    pub action: String,
}
#[derive(Clone, Copy, Debug, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ScrollToMode {
    Reveal,
    Position,
    Page,
}
#[derive(Clone, Copy, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ScrollToStrategy {
    #[default]
    Auto,
    ScrollToVisible,
    MakeRectVisible,
    ScrollBar,
    PageAction,
}
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScrollToOptions {
    pub observation_id: String,
    pub element_id: String,
    pub mode: ScrollToMode,
    #[serde(default)]
    pub vertical: Option<f64>,
    #[serde(default)]
    pub horizontal: Option<f64>,
    #[serde(default = "default_scroll_pages")]
    pub pages: u32,
    #[serde(default)]
    pub direction: Option<ScrollDirection>,
    #[serde(default)]
    pub strategy: ScrollToStrategy,
}
fn default_scroll_pages() -> u32 {
    1
}
#[derive(Clone, Copy, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ContextMenuMethod {
    #[default]
    Auto,
    ShowMenu,
    RightClick,
}
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ContextMenuOptions {
    pub observation_id: String,
    pub element_id: String,
    #[serde(default)]
    pub path: Option<Vec<String>>,
    #[serde(default)]
    pub menu_method: ContextMenuMethod,
    #[serde(default)]
    pub delivery: KeyDelivery,
}
