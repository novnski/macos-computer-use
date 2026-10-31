use serde::Deserialize;
use serde_json::Value;
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct GetBrowser {
    pub(crate) id: Option<String>,
    pub(crate) isolated: Option<bool>,
    pub(crate) visible: Option<bool>,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub(crate) struct GetTab {
    pub(crate) browser: String,
    pub(crate) tab_id: String,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Request {
    pub(crate) handle: String,
    pub(crate) operation: String,
    #[serde(default)]
    pub(crate) params: serde_json::Map<String, Value>,
}
