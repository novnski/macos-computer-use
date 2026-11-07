//! Optional sounds, selected by the user, coalesced after replies and never replayed after Stop.
use mcu_engine::{ActivityEntry, ActivityTask, OperatorStatus};
use objc2_app_kit::NSSound;
use objc2_foundation::NSString;
use serde_json::Value;
use std::{
    collections::{HashMap, HashSet},
    time::{Duration, Instant},
};
pub struct Sounds {
    announced: HashMap<(String, u64), HashSet<i32>>,
    failed: HashSet<String>,
    paused: bool,
    last: Instant,
    since: u64,
    /// VM-only readback of the last sound this run asked AppKit to play.
    played: Option<Value>,
}
impl Default for Sounds {
    fn default() -> Self {
        Self {
            announced: HashMap::new(),
            failed: HashSet::new(),
            paused: false,
            last: Instant::now() - Duration::from_secs(1),
            since: mcu_engine::now_ms(),
            played: None,
        }
    }
}
impl Sounds {
    pub fn update(
        &mut self,
        entries: &[ActivityEntry],
        tasks: &[ActivityTask],
        settings: &Value,
        operator: &OperatorStatus,
    ) {
        let stopped = operator.paused && !self.paused;
        self.paused = operator.paused;
        if settings["soundsEnabled"] != true {
            self.announced.clear();
            self.failed.clear();
            self.since = mcu_engine::now_ms();
            return;
        }
        let mut event = if stopped { Some("stopped") } else { None };
        if !operator.paused {
            let current = tasks
                .iter()
                .map(|t| (t.session.clone(), t.started_ms))
                .collect::<HashSet<_>>();
            if self
                .announced
                .iter()
                .any(|(key, pids)| !current.contains(key) && !pids.is_empty())
                && !operator.stopped_all
            {
                event = Some("finished");
            }
            self.announced.retain(|key, _| current.contains(key));
            for task in tasks {
                if let Some(pid) = task.app_pid
                    && self
                        .announced
                        .entry((task.session.clone(), task.started_ms))
                        .or_default()
                        .insert(pid)
                {
                    event = Some("started");
                }
            }
            for row in entries
                .iter()
                .filter(|r| r.started_ms >= self.since && r.state == "failed")
            {
                if self.failed.insert(row.id.clone()) {
                    event = Some(if row.error_code.as_deref() == Some("consent_denied") {
                        "blocked"
                    } else {
                        "failed"
                    });
                }
            }
        } else {
            self.announced.clear();
            self.failed.extend(entries.iter().map(|r| r.id.clone()));
        }
        let keep = entries
            .iter()
            .map(|r| r.id.as_str())
            .collect::<HashSet<_>>();
        self.failed.retain(|id| keep.contains(id.as_str()));
        let Some(event) = event else {
            return;
        };
        if !settings["soundEvents"]
            .as_array()
            .is_some_and(|events| events.iter().any(|v| v == event))
            || self.last.elapsed() < Duration::from_millis(500)
        {
            return;
        }
        let name = settings["soundName"].as_str().unwrap_or("Tink");
        if let Some(sound) = NSSound::soundNamed(&NSString::from_str(name)) {
            let started = sound.play();
            self.last = Instant::now();
            if std::env::var("MACOS_COMPUTER_USE_E2E_VM").as_deref() == Ok("1") {
                let count = self
                    .played
                    .as_ref()
                    .map_or(0, |p| p["count"].as_u64().unwrap_or(0));
                self.played = Some(
                    serde_json::json!({"event":event,"name":name,"started":started,"count":count+1}),
                );
            }
        }
    }
    pub fn probe(&self) -> Value {
        self.played.clone().unwrap_or(Value::Null)
    }
}
