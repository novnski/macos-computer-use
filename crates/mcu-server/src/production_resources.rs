//! Large result text stays available through a session-owned MCP resource.
use serde_json::{Value, json};
use std::{
    sync::Mutex,
    time::{Duration, Instant},
};

struct Entry {
    uri: String,
    name: String,
    text: String,
    created: Instant,
}
pub struct ResultLinks {
    pub threshold: usize,
    entries: Mutex<Vec<Entry>>,
}

impl ResultLinks {
    pub fn from_env() -> Result<Self, String> {
        let threshold = match std::env::var("MACOS_COMPUTER_USE_RESULT_LINK_CHARS") {
            Ok(value) if !value.is_empty() => value.parse::<usize>().map_err(
                |_| "MACOS_COMPUTER_USE_RESULT_LINK_CHARS must be 0 or an integer >= 24000",
            )?,
            _ => 60_000,
        };
        if threshold != 0 && threshold < 24_000 {
            return Err(
                "MACOS_COMPUTER_USE_RESULT_LINK_CHARS must be 0 or an integer >= 24000".into(),
            );
        }
        Ok(Self {
            threshold,
            entries: Mutex::new(Vec::new()),
        })
    }
    fn expire(entries: &mut Vec<Entry>) {
        entries.retain(|entry| entry.created.elapsed() < Duration::from_secs(1800));
    }
    pub(super) fn available(&self, uri: &str) -> bool {
        let mut entries = self.entries.lock().expect("result resources");
        Self::expire(&mut entries);
        entries.iter().any(|entry| entry.uri == uri)
    }
    pub fn store(&self, text: &str, name: &str) -> Result<Value, String> {
        if text.len() > 64 * 1024 * 1024 {
            return Err("result text exceeds the 64 MiB resource budget".into());
        }
        let mut entries = self.entries.lock().expect("result resources");
        Self::expire(&mut entries);
        while entries.len() >= 32
            || entries.iter().map(|entry| entry.text.len()).sum::<usize>() + text.len()
                > 64 * 1024 * 1024
        {
            entries.remove(0);
        }
        let uri = format!("macos-computer-use://results/{}", uuid::Uuid::new_v4());
        entries.push(Entry {
            uri: uri.clone(),
            name: name.into(),
            text: text.into(),
            created: Instant::now(),
        });
        Ok(
            json!({"type":"resource_link","uri":uri,"name":name,"mimeType":"text/plain","size":text.len(),"description":format!("The whole {name} ({} characters).",text.encode_utf16().count())}),
        )
    }
    pub fn list(&self) -> Value {
        let mut entries = self.entries.lock().expect("result resources");
        Self::expire(&mut entries);
        json!({"resources":entries.iter().map(|entry|json!({"uri":entry.uri,"name":entry.name,"mimeType":"text/plain","size":entry.text.len()})).collect::<Vec<_>>()})
    }
    pub fn read(&self, uri: &str) -> Option<Value> {
        let mut entries = self.entries.lock().expect("result resources");
        Self::expire(&mut entries);
        entries.iter().find(|entry| entry.uri == uri).map(
            |entry| json!({"resultType":"complete","ttlMs":Duration::from_secs(1800).saturating_sub(entry.created.elapsed()).as_millis() as u64,"cacheScope":"private","contents":[{"uri":uri,"mimeType":"text/plain","text":entry.text}]}),
        )
    }
}
