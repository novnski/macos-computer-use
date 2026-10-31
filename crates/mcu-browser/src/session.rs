use std::{
    collections::HashMap,
    sync::{Arc, Mutex},
};

use serde::Deserialize;
use serde_json::{Value, json};

use crate::{
    BrowserClient, BrowserControl, BrowserEndpoint, BrowserError, BrowserImage, BrowserRequest,
    BrowserTransport, discover,
};

#[derive(Clone)]
pub(crate) struct Binding {
    pub(crate) endpoint: BrowserEndpoint,
    pub(crate) client: Arc<BrowserClient>,
    tab: Option<i64>,
}
pub(crate) struct State {
    generation: u64,
    task: String,
    pub(crate) bindings: HashMap<String, Binding>,
    pub(crate) profiles: HashMap<String, crate::isolated::Profile>,
    launching: bool,
    pub(crate) artifacts: HashMap<String, crate::download_artifact::SavedArtifact>,
}

pub struct BrowserSession {
    owner: String,
    authority: Option<String>,
    pub(crate) state: Mutex<State>,
    pub(crate) uploads: Arc<crate::uploads::UploadStore>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct GetBrowser {
    id: Option<String>,
    isolated: Option<bool>,
    visible: Option<bool>,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct GetTab {
    browser: String,
    tab_id: String,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Request {
    handle: String,
    operation: String,
    #[serde(default)]
    params: serde_json::Map<String, Value>,
}

impl BrowserSession {
    pub fn new(owner: String, socket: Option<&std::path::Path>) -> Self {
        Self {
            owner,
            authority: socket.and_then(|path| mcu_engine::engine_socket_identity(path).ok()),
            uploads: Arc::new(crate::uploads::UploadStore::default()),
            state: Mutex::new(State {
                generation: 0,
                task: String::new(),
                bindings: HashMap::new(),
                profiles: HashMap::new(),
                launching: false,
                artifacts: HashMap::new(),
            }),
        }
    }
    pub fn authority_identity(&self) -> Option<&str> {
        self.authority.as_deref()
    }
    pub fn feedback_pid(&self, args: &Value, generation: u64) -> Option<i32> {
        let binding = self.binding(args["handle"].as_str()?, generation).ok()?;
        i32::try_from(binding.endpoint.browser_pid).ok()
    }
    pub fn reset(&self, generation: u64) {
        let mut state = self.state.lock().expect("browser session");
        if generation < state.generation {
            return;
        }
        self.uploads.clear(None);
        for (_, binding) in state.bindings.drain() {
            binding.client.close();
        }
        state.profiles.clear();
        state.artifacts.clear();
        state.launching = false;
        state.generation = generation;
        state.task = format!("rust-{}", uuid::Uuid::new_v4());
    }
    fn task(&self, generation: u64) -> Result<String, BrowserError> {
        let mut state = self.state.lock().expect("browser session");
        if generation < state.generation {
            return Err(BrowserError::Cancelled);
        }
        if generation != state.generation
            || state.task.is_empty()
            || (!state.bindings.is_empty()
                && state
                    .bindings
                    .values()
                    .all(|binding| binding.client.is_closed()))
        {
            for (_, binding) in state.bindings.drain() {
                binding.client.close();
            }
            state.profiles.clear();
            if generation != state.generation {
                state.artifacts.clear();
            }
            state.launching = false;
            state.generation = generation;
            state.task = format!("rust-{}", uuid::Uuid::new_v4());
        }
        Ok(state.task.clone())
    }
    pub(crate) fn binding(&self, handle: &str, generation: u64) -> Result<Binding, BrowserError> {
        let state = self.state.lock().expect("browser session");
        if state.generation != generation {
            return Err(BrowserError::Cancelled);
        }
        state
            .bindings
            .get(handle)
            .filter(|binding| !binding.client.is_closed())
            .cloned()
            .ok_or_else(|| {
                BrowserError::Unavailable(
                    "handle closed or unknown; explicitly get the browser/tab again and observe"
                        .into(),
                )
            })
    }
    async fn connect(
        &self,
        endpoint: BrowserEndpoint,
        tab: Option<i64>,
        generation: u64,
    ) -> Result<String, BrowserError> {
        let task = self.task(generation)?;
        if endpoint
            .isolated
            .as_ref()
            .is_some_and(|p| p.task_id != task)
        {
            return Err(BrowserError::Scope(
                "isolated browser belongs to another task".into(),
            ));
        }
        {
            let mut state = self.state.lock().expect("browser session");
            state
                .bindings
                .retain(|_, binding| !binding.client.is_closed());
            if let Some((handle, _)) = state.bindings.iter().find(|(_, b)| {
                b.endpoint.id == endpoint.id && b.tab == tab && !b.client.is_closed()
            }) {
                return Ok(handle.clone());
            }
            if state.bindings.len() >= 32 {
                return Err(BrowserError::Busy);
            }
        }
        let authority = self
            .authority
            .as_deref()
            .ok_or(BrowserError::Policy("browser_requires_connected_engine"))?;
        let client = Arc::new(
            BrowserClient::connect_content_scoped(&endpoint, tab, &task, &self.owner, authority)
                .await?,
        );
        let mut state = self.state.lock().expect("browser session");
        if state.generation != generation || state.task != task {
            client.close();
            return Err(BrowserError::Cancelled);
        }
        let handle = uuid::Uuid::new_v4().to_string();
        self.uploads.watch(handle.clone(), &client);
        state.bindings.insert(
            handle.clone(),
            Binding {
                endpoint,
                client,
                tab,
            },
        );
        Ok(handle)
    }
    pub(crate) async fn rpc(
        &self,
        binding: &Binding,
        operation: &str,
        mut params: serde_json::Map<String, Value>,
        control: BrowserControl,
    ) -> Result<Value, BrowserError> {
        if params.contains_key("policy")
            || params.contains_key("task")
            || params.contains_key("tabId")
            || params.contains_key("operation")
        {
            return Err(BrowserError::Scope("reserved browser fields".into()));
        }
        params.insert("operation".into(), json!(operation));
        if let Some(tab) = binding.tab {
            params.insert("tabId".into(), json!(tab));
        }
        let result = binding
            .client
            .call(
                BrowserRequest {
                    method: "MacOSComputerUse.rust".into(),
                    params: Value::Object(params),
                    session_id: None,
                },
                control,
            )
            .await?;
        if result["ok"] == true {
            return result
                .get("data")
                .cloned()
                .ok_or_else(|| BrowserError::Uncertain("invalid browser reply".into()));
        }
        let code = result["error"]["code"]
            .as_str()
            .filter(|code| {
                !code.is_empty()
                    && code.len() <= 64
                    && code.bytes().all(|b| b.is_ascii_lowercase() || b == b'_')
            })
            .unwrap_or("browser_operation_failed")
            .to_owned();
        Err(BrowserError::Operation {
            code,
            uncertain: result["error"]["delivery"] != "not_delivered",
        })
    }
    pub async fn list(&self) -> Value {
        let browsers=discover(&self.owner).await.into_iter().filter(|endpoint|endpoint.isolated.is_none()).map(|endpoint|json!({
            "id":endpoint.id,"name":endpoint.name,"type":"extension","protocolVersion":endpoint.protocol_version,
            "protocolSupportsContent":endpoint.protocol_version>=4,"policyReady":endpoint.policy_ready,
        })).collect::<Vec<_>>();
        json!(browsers)
    }
    pub async fn call(
        &self,
        method: &str,
        args: Value,
        generation: u64,
        control: BrowserControl,
    ) -> Result<Value, BrowserError> {
        if control.cancellation.is_cancelled() {
            return Err(BrowserError::Cancelled);
        }
        match method {
            "browser.list" => Ok(self.list().await),
            "browser.close" => {
                let handle = args["handle"]
                    .as_str()
                    .ok_or_else(|| BrowserError::Scope("browser handle required".into()))?;
                let binding = self.binding(handle, generation)?;
                if binding.tab.is_some() {
                    return Err(BrowserError::Scope("browser handle required".into()));
                }
                let profile = {
                    let mut state = self.state.lock().expect("browser session");
                    let profile = state.profiles.remove(&binding.endpoint.id).ok_or_else(|| {
                        BrowserError::Scope("only an owned isolated browser can be closed".into())
                    })?;
                    state.bindings.retain(|_, b| {
                        if b.endpoint.id == binding.endpoint.id {
                            b.client.close();
                            false
                        } else {
                            true
                        }
                    });
                    profile
                };
                profile.close().await?;
                Ok(json!({"closed":true}))
            }
            "browser.get" => {
                let args: GetBrowser = serde_json::from_value(args)
                    .map_err(|_| BrowserError::Scope("getBrowser expects {id?}".into()))?;
                if args.isolated == Some(true) {
                    if args.id.is_some() || args.visible == Some(true) {
                        return Err(BrowserError::Scope(
                            "isolated browsers are headless and selected without id".into(),
                        ));
                    }
                    let task = self.task(generation)?;
                    let existing = {
                        let mut state = self.state.lock().expect("browser session");
                        if state.launching {
                            return Err(BrowserError::Busy);
                        }
                        let existing = state.profiles.keys().next().cloned();
                        if existing.is_none() {
                            state.launching = true;
                        }
                        existing
                    };
                    if let Some(id) = existing {
                        if let Some(endpoint) =
                            discover(&task).await.into_iter().find(|e| e.id == id)
                        {
                            let handle = self.connect(endpoint.clone(), None, generation).await?;
                            return Ok(
                                json!({"handle":handle,"id":endpoint.id,"name":endpoint.name,"isolated":true}),
                            );
                        }
                        return Err(BrowserError::Unavailable(
                            "isolated browser disconnected; observe cleanup before launching again"
                                .into(),
                        ));
                    }
                    let _launch_guard = LaunchGuard {
                        session: self,
                        generation,
                        task: task.clone(),
                    };
                    let launched = crate::isolated::launch(task.clone(), &control).await;
                    {
                        let mut state = self.state.lock().expect("browser session");
                        if state.generation == generation && state.task == task {
                            state.launching = false;
                        }
                    }
                    let (profile, endpoint) = launched?;
                    {
                        let mut state = self.state.lock().expect("browser session");
                        if state.generation != generation || state.task != task {
                            return Err(BrowserError::Cancelled);
                        }
                        state.profiles.insert(endpoint.id.clone(), profile);
                    }
                    let handle = self.connect(endpoint.clone(), None, generation).await?;
                    return Ok(
                        json!({"handle":handle,"id":endpoint.id,"name":endpoint.name,"isolated":true}),
                    );
                }
                if args.visible.is_some() {
                    return Err(BrowserError::Scope(
                        "visible is only an isolated-browser option".into(),
                    ));
                }
                let endpoints = discover(&self.owner)
                    .await
                    .into_iter()
                    .filter(|endpoint| endpoint.isolated.is_none())
                    .filter(|endpoint| {
                        args.id.as_ref().is_none_or(|id| {
                            endpoint.id == *id || endpoint.name.eq_ignore_ascii_case(id)
                        })
                    })
                    .collect::<Vec<_>>();
                if endpoints.len() != 1 {
                    return Err(BrowserError::Unavailable("select one connected browser by its exact id; reload the extension for protocol 4".into()));
                }
                let endpoint = endpoints.into_iter().next().expect("one endpoint");
                let handle = self.connect(endpoint.clone(), None, generation).await?;
                Ok(json!({"handle":handle,"id":endpoint.id,"name":endpoint.name}))
            }
            "browser.tab" => {
                let args: GetTab = serde_json::from_value(args)
                    .map_err(|_| BrowserError::Scope("tab expects {browser,tabId}".into()))?;
                let browser = self.binding(&args.browser, generation)?;
                if browser.tab.is_some() {
                    return Err(BrowserError::Scope("browser handle required".into()));
                }
                let id = args
                    .tab_id
                    .rsplit(':')
                    .next()
                    .unwrap_or("")
                    .parse::<i64>()
                    .map_err(|_| BrowserError::Scope("invalid tab id".into()))?;
                if args.tab_id.contains(':')
                    && !args
                        .tab_id
                        .starts_with(&format!("{}:", browser.endpoint.id))
                {
                    return Err(BrowserError::Scope("tab belongs to another browser".into()));
                }
                let handle = self
                    .connect(browser.endpoint.clone(), Some(id), generation)
                    .await?;
                let binding = self.binding(&handle, generation)?;
                let info = self
                    .rpc(&binding, "info", serde_json::Map::new(), control)
                    .await?;
                Ok(
                    json!({"handle":handle,"id":format!("{}:{id}",browser.endpoint.id),"browserId":browser.endpoint.id,"providerTabId":id.to_string(),"title":info["tab"]["title"],"url":info["tab"]["url"]}),
                )
            }
            "browser.request" => {
                let args: Request = serde_json::from_value(args).map_err(|_| {
                    BrowserError::Scope("request expects {handle,operation,params?}".into())
                })?;
                if !crate::services::supported_operation(&args.operation) {
                    return Err(BrowserError::Unsupported);
                }
                if args.operation == "upload_discard" {
                    return self.uploads.discard_ids(&args.handle, &args.params);
                }
                if args.operation == "download_artifact" {
                    return self
                        .download_artifact(&args.handle, args.params, control)
                        .await;
                }
                let binding = self.binding(&args.handle, generation)?;
                if args.operation == "snapshot_export" {
                    return self.export_snapshot(&binding, args.params, control).await;
                }
                let operation_started = std::time::Instant::now();
                let data = self
                    .rpc(&binding, &args.operation, args.params, control.clone())
                    .await?;
                if matches!(
                    args.operation.as_str(),
                    "trace_stop"
                        | "recording_stop"
                        | "download_media"
                        | "content_export"
                        | "download"
                        | "download_poll"
                ) {
                    let mut control = control;
                    control.deadline = control.deadline.saturating_sub(operation_started.elapsed());
                    return self
                        .finish_service(&binding, &args.operation, data, control)
                        .await;
                }
                if args.operation == "close" {
                    binding.client.close();
                    self.state
                        .lock()
                        .expect("browser session")
                        .bindings
                        .remove(&args.handle);
                }
                Ok(data)
            }
            _ => Err(BrowserError::Unsupported),
        }
    }
    pub async fn capture(
        &self,
        args: Value,
        generation: u64,
        control: BrowserControl,
    ) -> Result<BrowserImage, BrowserError> {
        let handle = args
            .get("handle")
            .and_then(Value::as_str)
            .ok_or_else(|| BrowserError::Scope("tab handle required".into()))?;
        if args.as_object().is_none_or(|args| {
            args.keys().any(|key| {
                !["handle", "fullPage", "clip", "locator", "ref", "frame"].contains(&key.as_str())
            })
        }) {
            return Err(BrowserError::Unsupported);
        }
        let binding = self.binding(handle, generation)?;
        if binding.tab.is_none() {
            return Err(BrowserError::Scope("tab handle required".into()));
        }
        let mut params = args.as_object().expect("checked object").clone();
        params.remove("handle");
        let reply = self.rpc(&binding, "screenshot", params, control).await?;
        crate::image::redact(reply)
    }
}

struct LaunchGuard<'a> {
    session: &'a BrowserSession,
    generation: u64,
    task: String,
}
impl Drop for LaunchGuard<'_> {
    fn drop(&mut self) {
        let mut state = self.session.state.lock().expect("browser session");
        if state.generation == self.generation && state.task == self.task {
            state.launching = false;
        }
    }
}

impl Drop for BrowserSession {
    fn drop(&mut self) {
        self.reset(u64::MAX);
    }
}
