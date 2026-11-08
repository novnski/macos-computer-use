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
#[path = "structured_files.rs"]
mod files;
#[path = "structured_intents.rs"]
mod intents;
#[path = "structured_process.rs"]
mod process;
#[path = "structured_scripts.rs"]
mod scripts;
#[path = "structured_shortcuts.rs"]
mod shortcuts;
use files::{Directory, utf8, write_private};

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
    generation_exhausted: bool,
    global_change: u64,
    app_changes: HashMap<i32, u64>,
    observed: HashMap<(String, i32), (u64, String)>,
    session_births: HashMap<String, (uuid::Uuid, u64)>,
    /// Why the newest change happened, keyed by app (None: every app), with its generation.
    reasons: HashMap<Option<i32>, (u64, &'static str)>,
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
    /// A dispatched action left this app's effect unconfirmed or changed its window context.
    /// Every session must publish a fresh look after this generation before observation-free input.
    pub(crate) fn require_public_look_after(&self, pid: i32) {
        self.changed(Some(pid), None);
    }
    /// Reserve immediately after a batch mutation, before any later read, without gating a
    /// known-completed batch. The batch activates its last token only if output is uncertain.
    pub(crate) fn reserve_generation(&self) -> u64 {
        let mut state = self
            .state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        match state.generation.checked_add(1) {
            Some(next) if !state.generation_exhausted => {
                state.generation = next;
                next
            }
            _ => {
                state.generation_exhausted = true;
                state.observed.clear();
                u64::MAX
            }
        }
    }
    pub(crate) fn require_public_look_at_least(&self, pid: i32, token: u64) {
        let mut state = self
            .state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if state.generation_exhausted || token == 0 || token > state.generation {
            state.generation_exhausted = true;
            state.observed.clear();
            return;
        }
        if state.app_changes.len() >= 1024 && !state.app_changes.contains_key(&pid) {
            let newest = state.app_changes.values().copied().max().unwrap_or(0);
            state.global_change = state.global_change.max(token).max(newest);
            state.app_changes.clear();
        }
        let entry = state.app_changes.entry(pid).or_insert(0);
        *entry = (*entry).max(token);
    }
    /// Sample the birth clock atomically with canonical session enrollment. The caller holds
    /// the session-registry mutex; the closure must only register that one canonical lease.
    pub(crate) fn register_session_birth(
        &self,
        session: &str,
        register: impl FnOnce() -> Result<uuid::Uuid, EngineError>,
    ) -> Result<(), EngineError> {
        let mut state = self
            .state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if state.session_births.len() >= 1024 && !state.session_births.contains_key(session) {
            return Err(failure(
                "engine_session_capacity",
                "Session freshness capacity is full; no session was enrolled.",
                "none",
            ));
        }
        let birth = state.generation;
        let lease = register()?;
        if !state
            .session_births
            .get(session)
            .is_some_and(|(current, _)| *current == lease)
        {
            state.observed.retain(|(owner, _), _| owner != session);
            state.session_births.insert(session.into(), (lease, birth));
        }
        Ok(())
    }
    pub(crate) fn forget_session(&self, session: &str) {
        let mut state = self
            .state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        state.session_births.remove(session);
        state.observed.retain(|(owner, _), _| owner != session);
    }
    /// Explicit owner-bound observation authority is checked without publishing a look.
    pub(crate) fn require_explicit_observation(
        &self,
        session: &str,
        pid: i32,
        generation: u64,
    ) -> Result<(), EngineError> {
        let state = self
            .state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let changed = state
            .global_change
            .max(state.app_changes.get(&pid).copied().unwrap_or(0));
        if state.generation_exhausted
            || !state.session_births.contains_key(session)
            || generation < changed
        {
            return Err(failure(
                "observation_required",
                "The observation predates an unconfirmed action or window change. Observe again; nothing was sent.",
                "none",
            ));
        }
        Ok(())
    }
    fn changed(&self, pid: Option<i32>, reason: Option<&'static str>) {
        let mut state = self
            .state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let Some(generation) = state
            .generation
            .checked_add(1)
            .filter(|_| !state.generation_exhausted)
        else {
            state.generation_exhausted = true;
            state.observed.clear();
            return;
        };
        state.generation = generation;
        if let Some(pid) = pid {
            if state.app_changes.len() >= 1024 {
                state.global_change = generation;
                state.app_changes.clear();
                state.reasons.clear();
            }
            state.app_changes.insert(pid, generation);
        } else {
            state.global_change = generation;
        }
        match reason {
            Some(reason) => {
                state.reasons.insert(pid, (generation, reason));
            }
            None => {
                state.reasons.remove(&pid);
            }
        }
    }
    pub(crate) fn acknowledge_observed(
        &self,
        session: &str,
        pid: i32,
        generation: u64,
        id: &str,
    ) -> Result<(), EngineError> {
        let mut state = self
            .state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let changed = state
            .global_change
            .max(state.app_changes.get(&pid).copied().unwrap_or(0));
        if state.generation_exhausted
            || !state.session_births.contains_key(session)
            || generation < changed
        {
            return Err(failure(
                "observation_required",
                "This look predates a later action. Observe again; nothing was sent.",
                "none",
            ));
        }
        // Eviction only asks an older session for another look; it never grants authority.
        if state.observed.len() >= 1024
            && let Some(key) = state.observed.keys().next().cloned()
        {
            state.observed.remove(&key);
        }
        let entry = state
            .observed
            .entry((session.into(), pid))
            .or_insert_with(|| (generation, id.into()));
        if generation >= entry.0 {
            *entry = (generation, id.into());
        }
        Ok(())
    }
    /// A family was abandoned after a commit may have applied. Remove the session's look only if
    /// it is exactly this family, never a newer look of the same app.
    pub(crate) fn forget_abandoned_look(&self, session: &str, pid: i32, ids: &[String]) {
        let mut state = self
            .state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let key = (session.to_owned(), pid);
        if state
            .observed
            .get(&key)
            .is_some_and(|(_, id)| ids.contains(id))
        {
            state.observed.remove(&key);
        }
    }
    /// Hidden automatic refresh requires a genuine accepted look; session birth only permits
    /// an initial exact app-menu command and never authorizes an unseen focused target.
    pub(crate) fn published_look_id(&self, session: &str, pid: i32) -> Result<String, EngineError> {
        let state = self
            .state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let changed = state
            .global_change
            .max(state.app_changes.get(&pid).copied().unwrap_or(0));
        let current = state.observed.get(&(session.into(), pid));
        if state.generation_exhausted
            || !state.session_births.contains_key(session)
            || current.is_none_or(|(generation, _)| *generation < changed)
        {
            return Err(failure(
                "observation_required",
                "Explicitly read the app before an automatic refresh. Nothing was sent.",
                "none",
            ));
        }
        Ok(current.expect("checked published look").1.clone())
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
        let Some((_, birth)) = state.session_births.get(session) else {
            return Err(failure(
                "observation_required",
                "The session is not enrolled for freshness; nothing was sent.",
                "none",
            ));
        };
        let birth = *birth;
        let observed = state
            .observed
            .get(&(session.into(), pid))
            .map_or(0, |(generation, _)| *generation)
            .max(birth);
        if state.generation_exhausted || observed < changed {
            // Name a known cause only when it is the newest change this look has not seen.
            let app_change = state.app_changes.get(&pid).copied().unwrap_or(0);
            let reason = [(Some(pid), app_change), (None, state.global_change)]
                .into_iter()
                .filter(|(_, generation)| *generation > observed && *generation == changed)
                .find_map(|(key, generation)| {
                    state
                        .reasons
                        .get(&key)
                        .filter(|(noted, _)| *noted == generation)
                        .map(|(_, reason)| *reason)
                });
            return Err(failure(
                "observation_required",
                match reason {
                    Some(reason) => format!(
                        "The app may have changed since it was last observed: {reason}. Observe the app before another command. Nothing was sent."
                    ),
                    None => "The app may have changed since it was last observed. Observe the app before another command. Nothing was sent.".to_string(),
                },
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
    // Scripts name their target app; shortcuts can change any app.
    engine.structured.changed(
        pid,
        Some(if pid.is_some() {
            "a script ran in it"
        } else {
            "a shortcut ran since it was last observed"
        }),
    );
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
