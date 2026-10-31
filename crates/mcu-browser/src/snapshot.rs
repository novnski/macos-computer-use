//! Snapshot byte-budget spill uses the same private, verified artifact boundary.
use crate::{BrowserControl, BrowserError, BrowserSession, session::Binding};
use serde_json::{Value, json};
impl BrowserSession {
    pub(crate) async fn export_snapshot(
        &self,
        binding: &Binding,
        params: serde_json::Map<String, Value>,
        control: BrowserControl,
    ) -> Result<Value, BrowserError> {
        if params.keys().any(|key| key != "text") {
            return Err(BrowserError::Scope(
                "snapshot export expects text only".into(),
            ));
        }
        let text = params
            .get("text")
            .and_then(Value::as_str)
            .filter(|text| text.len() <= 1024 * 1024)
            .ok_or_else(|| BrowserError::Scope("snapshot spill exceeds 1 MiB".into()))?
            .to_owned();
        let until = std::time::Instant::now() + control.deadline;
        let authorized = self
            .rpc(
                binding,
                "snapshot_export",
                serde_json::Map::new(),
                control.clone(),
            )
            .await?;
        if authorized["authorized"] != true {
            return Err(BrowserError::Scope(
                "snapshot export authorization missing".into(),
            ));
        }
        tokio::task::spawn_blocking(move || {
            crate::artifact::save_controlled(
                "snapshots",
                "snapshot.txt",
                text.as_bytes(),
                &json!({"kind":"snapshot","mimeType":"text/plain"}),
                &control.cancellation,
                until,
            )
        })
        .await
        .map_err(|_| crate::artifact::error())?
    }
}
