//! Structured services retain their own cancellation/cleanup boundary and never replay actions.
use crate::{AppTarget, EngineError, LocalEngine, RequestControl, RunningApplication};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    collections::HashMap,
    fs,
    path::{Path, PathBuf},
    sync::Mutex,
    time::{Duration, Instant},
};

#[path = "structured_checks.rs"]
mod checks;
#[path = "structured_intents.rs"]
mod intents;
#[path = "structured_process.rs"]
mod process;
#[path = "structured_scripts.rs"]
mod scripts;
#[path = "structured_shortcuts.rs"]
mod shortcuts;

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct StructuredOptions {
    pub action: String,
    #[serde(default)]
    pub args: Value,
}
#[derive(Default)]
pub(crate) struct Registry {
    state: Mutex<State>,
}
#[derive(Default)]
struct State {
    active: HashMap<String, RequestControl>,
    pending: HashMap<String, Instant>,
    generation: u64,
    global_change: u64,
    app_changes: HashMap<i32, u64>,
    observed: HashMap<(String, i32), u64>,
}
struct Run<'a> {
    id: String,
    registry: &'a Registry,
    control: RequestControl,
}
impl Drop for Run<'_> {
    fn drop(&mut self) {
        self.registry
            .state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .active
            .remove(&self.id);
    }
}
impl Registry {
    pub(crate) fn generation(&self) -> u64 {
        self.state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .generation
    }
    fn changed(&self, pid: Option<i32>) {
        let mut state = self
            .state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if state.generation == u64::MAX {
            state.generation = 0;
            state.global_change = 1;
            state.app_changes.clear();
            state.observed.clear();
        }
        state.generation += 1;
        let generation = state.generation;
        if let Some(pid) = pid {
            if state.app_changes.len() >= 1024 {
                state.global_change = generation;
                state.app_changes.clear();
            }
            state.app_changes.insert(pid, generation);
        } else {
            state.global_change = generation;
        }
    }
    pub(crate) fn observed(&self, session: &str, pid: i32, generation: u64) {
        let mut state = self
            .state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        // Eviction only asks an older session for another look; it never grants authority.
        if state.observed.len() >= 1024 {
            if let Some(key) = state.observed.keys().next().cloned() {
                state.observed.remove(&key);
            }
        }
        state.observed.insert((session.into(), pid), generation);
    }
    pub(crate) fn require_fresh_observation(
        &self,
        session: &str,
        pid: i32,
    ) -> Result<(), EngineError> {
        let state = self
            .state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let changed = state
            .global_change
            .max(state.app_changes.get(&pid).copied().unwrap_or(0));
        let observed = state
            .observed
            .get(&(session.into(), pid))
            .copied()
            .unwrap_or(0);
        if observed < changed {
            return Err(failure(
                "observation_required",
                "A script or shortcut ran since this app was observed. Observe the app before another command. Nothing was sent.",
                "none",
            ));
        }
        Ok(())
    }
    fn register(&self, args: &Value, control: &RequestControl) -> Result<Run<'_>, EngineError> {
        let id = match args.get("runId") {
            Some(Value::String(id)) if !id.is_empty() && id.len() <= 100 => id.clone(),
            Some(_) => {
                return Err(invalid(
                    "runId must be a nonempty string of at most 100 bytes",
                ));
            }
            None => uuid::Uuid::new_v4().to_string(),
        };
        let mut state = self
            .state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        state
            .pending
            .retain(|_, at| at.elapsed() < Duration::from_secs(120));
        if state.pending.remove(&id).is_some() {
            return Err(failure(
                "cancelled",
                "The run was cancelled before it started. Nothing ran.",
                "none",
            ));
        }
        if state.active.contains_key(&id) {
            return Err(invalid("runId is already in use"));
        }
        if state.active.len() >= 4 {
            return Err(failure(
                "structured_busy",
                "Four structured runs are already in progress. Nothing ran.",
                "none",
            ));
        }
        state.active.insert(id.clone(), control.clone());
        Ok(Run {
            id,
            registry: self,
            control: control.clone(),
        })
    }
    fn cancel(&self, args: &Value) -> Result<Value, EngineError> {
        let ids = args["runIds"]
            .as_array()
            .filter(|ids| !ids.is_empty() && ids.len() <= 16)
            .ok_or_else(|| invalid("runIds must list 1–16 run IDs"))?;
        if ids
            .iter()
            .any(|id| id.as_str().is_none_or(|id| id.is_empty() || id.len() > 100))
        {
            return Err(invalid("Invalid run ID"));
        }
        let mut state = self
            .state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        state
            .pending
            .retain(|_, at| at.elapsed() < Duration::from_secs(120));
        let (mut cancelled, mut precancelled) = (0, 0);
        for id in ids {
            let id = id.as_str().unwrap_or_default();
            if let Some(control) = state.active.get(id) {
                control.cancel();
                cancelled += 1;
            } else if state.pending.len() < 256 {
                state.pending.insert(id.into(), Instant::now());
                precancelled += 1;
            }
        }
        Ok(json!({"cancelled":cancelled,"precancelled":precancelled}))
    }
}
pub(crate) fn handle(
    engine: &LocalEngine,
    options: StructuredOptions,
    control: &RequestControl,
) -> Result<Value, EngineError> {
    if !options.args.is_object() && !options.args.is_null() {
        return Err(invalid("args must be an object"));
    }
    let result = match options.action.as_str() {
        "structured_cancel" => engine.structured.cancel(&options.args),
        "shortcuts" => shortcuts::list_result(&options.args, control),
        "app_actions" => intents::report(&options.args, control),
        "shortcut_run" => shortcuts::run(engine, &options.args, control),
        "script_run" => scripts::run(engine, &options.args, control),
        _ => Err(invalid("Unknown structured action")),
    };
    result.map_err(|error| {
        if error.details().is_some() {
            return error;
        }
        let outcome = if error.outcome() == mcu_protocol::Outcome::Unknown {
            "unknown"
        } else {
            "none"
        };
        failure(error.code(), error.to_string(), outcome)
    })
}
fn invalid(message: impl Into<String>) -> EngineError {
    failure("invalid_input", message, "none")
}
fn failure(code: impl Into<String>, message: impl Into<String>, outcome: &str) -> EngineError {
    EngineError::Structured {
        code: code.into(),
        message: message.into(),
        details: json!({"outcome":outcome}),
    }
}
fn io(error: impl std::fmt::Display) -> EngineError {
    failure("structured_io_failed", error.to_string(), "none")
}
fn number(args: &Value, key: &str, default: u64, min: u64, max: u64) -> Result<u64, EngineError> {
    match args.get(key) {
        None => Ok(default),
        Some(value) => value
            .as_u64()
            .filter(|n| *n >= min && *n <= max)
            .ok_or_else(|| invalid(format!("{key} must be an integer from {min} to {max}"))),
    }
}
fn text<'a>(args: &'a Value, key: &str, max: usize) -> Result<&'a str, EngineError> {
    args[key]
        .as_str()
        .filter(|s| !s.trim().is_empty() && s.len() <= max)
        .ok_or_else(|| {
            invalid(format!(
                "{key} must be a nonempty string of at most {max} bytes"
            ))
        })
}
struct Directory(PathBuf);
impl Directory {
    fn new(prefix: &str) -> Result<Self, EngineError> {
        use std::os::unix::fs::DirBuilderExt;
        let path = std::env::temp_dir().join(format!("mcu-{prefix}-{}", uuid::Uuid::new_v4()));
        fs::DirBuilder::new()
            .mode(0o700)
            .create(&path)
            .map_err(io)?;
        Ok(Self(path))
    }
}
impl Drop for Directory {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}
fn write_private(path: &Path, bytes: &[u8]) -> Result<(), EngineError> {
    use std::{io::Write, os::unix::fs::OpenOptionsExt};
    let mut file = fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(path)
        .map_err(io)?;
    file.write_all(bytes).map_err(io)
}
fn guard(engine: &LocalEngine, run: &Run<'_>, app: &RunningApplication) -> Result<(), EngineError> {
    run.control.check_before_dispatch()?;
    engine.require_operator(&run.control, app)?;
    if app.pid == 0 {
        engine.operator.require_allowed(
            run.control.session_id(),
            Some(&format!("name:{}", app.name)),
        )?;
    }
    if app.pid > 0 {
        let live = crate::native::resolve_target(&AppTarget::Pid { pid: app.pid })?;
        if live.bundle_id != app.bundle_id {
            return Err(failure(
                "app_terminated",
                "The script target changed identity.",
                "none",
            ));
        }
    } else {
        crate::native::structured_authorize_installed(app)?;
    }
    Ok(())
}
fn invalidate(engine: &LocalEngine, pid: Option<i32>) {
    engine.structured.changed(pid);
    let mut store = engine.observation_store();
    let ids = store
        .active
        .iter()
        .filter_map(|(id, value)| {
            pid.is_none_or(|pid| value.app.pid == pid)
                .then_some(id.clone())
        })
        .collect::<Vec<_>>();
    for id in ids {
        store.retire(&id);
    }
    engine
        .system_authorities
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
        .retain(|_, value| {
            pid.is_some_and(|pid| {
                value
                    .snapshot
                    .app
                    .as_ref()
                    .is_some_and(|app| app.pid != pid)
            })
        });
}
pub(crate) fn installed_apps() -> Vec<PathBuf> {
    let mut bases = vec![
        PathBuf::from("/Applications"),
        PathBuf::from("/Applications/Utilities"),
        PathBuf::from("/System/Applications"),
        PathBuf::from("/System/Applications/Utilities"),
    ];
    if let Some(home) = std::env::var_os("HOME") {
        bases.push(PathBuf::from(home).join("Applications"));
    }
    let mut paths = bases
        .into_iter()
        .filter_map(|base| fs::read_dir(base).ok())
        .flatten()
        .filter_map(Result::ok)
        .map(|entry| entry.path())
        .filter(|path| path.extension().is_some_and(|ext| ext == "app"))
        .take(4096)
        .collect::<Vec<_>>();
    paths.sort();
    paths.dedup();
    paths
}
fn utf8(bytes: &[u8], limit: usize) -> Option<(String, bool)> {
    let mut end = bytes.len().min(limit);
    for _ in 0..4 {
        if let Ok(text) = std::str::from_utf8(&bytes[..end]) {
            return Some((text.into(), bytes.len() > end));
        }
        if bytes.len() <= limit || end == 0 {
            break;
        }
        end -= 1;
    }
    None
}
