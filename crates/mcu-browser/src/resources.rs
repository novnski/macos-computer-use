//! Provisional ownership is registered before effects and released only by an independent guardian.
use crate::{
    BrowserEndpoint, BrowserError,
    resource_authority::ResourceAuthority,
    resource_marker::{self, ResourceMarker},
    uploads::UploadStore,
};
use mcu_engine::{
    SessionResourceKind, SessionResourcePhase, SessionResourceRecovery, SessionResourceRequest,
};
use serde_json::{Value, json};
use std::{
    collections::HashMap,
    fs,
    os::unix::fs::DirBuilderExt,
    path::{Path, PathBuf},
    sync::{
        Arc, Mutex, Weak,
        atomic::{AtomicBool, AtomicUsize, Ordering},
    },
    time::{Duration, Instant},
};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
pub(crate) struct LeaseAdmission {
    retired: bool,
    writers: usize,
}
pub(crate) struct ServerLease {
    pub recovery: SessionResourceRecovery,
    #[expect(
        dead_code,
        reason = "Retained resource task identity for lifecycle integration"
    )]
    pub task: String,
    pub endpoint: Mutex<Option<BrowserEndpoint>>,
    admission: Mutex<LeaseAdmission>,
    manager: Weak<ResourceManager>,
    complete: AtomicBool,
    failed: AtomicBool,
}
impl ServerLease {
    pub(crate) fn begin_write(self: &Arc<Self>) -> Result<LeaseWrite, BrowserError> {
        let mut a = self.admission.lock().expect("browser resource admission");
        if a.retired {
            return Err(BrowserError::Cancelled);
        }
        a.writers += 1;
        Ok(LeaseWrite(self.clone()))
    }
    pub(crate) fn retire(self: &Arc<Self>) {
        if let Some(manager) = self.manager.upgrade() {
            manager.retire(self.clone());
        }
    }
    pub(crate) fn header(&self) -> Result<String, BrowserError> {
        use base64::Engine;
        let bytes = serde_json::to_vec(&self.recovery).map_err(|_| crate::artifact::error())?;
        if bytes.len() > 8192 {
            return Err(BrowserError::Scope(
                "browser resource metadata exceeds8 KiB".into(),
            ));
        }
        Ok(base64::engine::general_purpose::STANDARD.encode(bytes))
    }
    pub(crate) async fn wait(self: &Arc<Self>, timeout: Duration) -> Result<(), BrowserError> {
        let until = Instant::now() + timeout;
        while !self.complete.load(Ordering::Acquire) {
            if Instant::now() >= until {
                return Err(BrowserError::Uncertain(
                    "independent browser resource cleanup remains unconfirmed".into(),
                ));
            }
            if self.failed.load(Ordering::Acquire)
                && let Some(manager) = self.manager.upgrade()
            {
                manager.refresh(self.clone()).await;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        Ok(())
    }
    pub(crate) fn marker(&self) -> Result<ResourceMarker, BrowserError> {
        resource_marker::read(&self.recovery)
    }
}
pub(crate) struct LeaseWrite(Arc<ServerLease>);
impl Drop for LeaseWrite {
    fn drop(&mut self) {
        let mut a = self.0.admission.lock().expect("browser resource admission");
        a.writers -= 1;
    }
}
pub(crate) struct ResourceManager {
    authority: Option<ResourceAuthority>,
    pub uploads: Arc<UploadStore>,
    active: Mutex<HashMap<String, Arc<ServerLease>>>,
    retired: Mutex<Vec<Arc<ServerLease>>>,
    jobs: AtomicUsize,
    runtime: Mutex<Option<tokio::runtime::Handle>>,
}
struct Job(Arc<ResourceManager>);
impl Drop for Job {
    fn drop(&mut self) {
        self.0.jobs.fetch_sub(1, Ordering::AcqRel);
    }
}
impl ResourceManager {
    pub(crate) fn new(
        owner: String,
        socket: Option<&Path>,
        uploads: Arc<UploadStore>,
    ) -> Arc<Self> {
        Arc::new(Self {
            authority: socket.and_then(|p| ResourceAuthority::new(p, owner).ok()),
            uploads,
            active: Mutex::new(HashMap::new()),
            retired: Mutex::new(Vec::new()),
            jobs: AtomicUsize::new(0),
            runtime: Mutex::new(tokio::runtime::Handle::try_current().ok()),
        })
    }
    pub(crate) fn reserve(
        self: &Arc<Self>,
        key: String,
        task: String,
        kind: SessionResourceKind,
        profile: Option<PathBuf>,
        endpoint: Option<BrowserEndpoint>,
    ) -> Result<Arc<ServerLease>, BrowserError> {
        if let Ok(handle) = tokio::runtime::Handle::try_current() {
            *self.runtime.lock().expect("resource runtime") = Some(handle);
        }
        let mut active = self.active.lock().expect("browser resources");
        if let Some(lease) = active.get(&key) {
            return Ok(lease.clone());
        }
        if active.len() >= 32
            || self
                .retired
                .lock()
                .expect("retired browser resources")
                .iter()
                .filter(|l| !l.complete.load(Ordering::Acquire))
                .count()
                >= 32
        {
            return Err(BrowserError::Busy);
        }
        let authority = self
            .authority
            .as_ref()
            .ok_or(BrowserError::Policy("browser_requires_connected_engine"))?
            .clone();
        let id = uuid::Uuid::new_v4();
        let upload = if kind == SessionResourceKind::BrowserTask {
            let root = crate::artifact::root("uploads")?;
            let _admission = crate::artifact_budget::admit(&root, 65536)?;
            let upload = root.join(id.to_string());
            fs::DirBuilder::new()
                .mode(0o700)
                .create(&upload)
                .map_err(|_| crate::artifact::error())?;
            Some(upload)
        } else {
            None
        };
        let status = match authority.request(
            SessionResourceRequest::Reserve {
                resource_id: id,
                kind,
                profile_path: profile.clone(),
                upload_root: upload.clone(),
            },
            false,
        ) {
            Ok(status) => status,
            Err(error) => {
                if let Some(upload) = &upload {
                    let _ = fs::remove_dir(upload);
                }
                return Err(error);
            }
        };
        let recovery = SessionResourceRecovery {
            engine_socket: authority.socket.clone(),
            lease: status,
            kind,
            profile_path: profile,
            upload_root: upload,
        };
        let marker = ResourceMarker {
            version: 1,
            recovery: recovery.clone(),
            task_id: task.clone(),
            endpoint_id: endpoint.as_ref().map(|e| e.id.clone()),
            registry: crate::registry_dir(),
            launch_phase: "reserved".into(),
            chrome_owner: None,
            chrome_group: None,
            chrome_executable: None,
            guardian: None,
        };
        let lease = Arc::new(ServerLease {
            recovery,
            task,
            endpoint: Mutex::new(endpoint),
            admission: Mutex::new(LeaseAdmission {
                retired: false,
                writers: 0,
            }),
            manager: Arc::downgrade(self),
            complete: AtomicBool::new(false),
            failed: AtomicBool::new(false),
        });
        active.insert(key, lease.clone());
        drop(active);
        if let Err(error) = resource_marker::write(&marker) {
            self.retire(lease.clone());
            return Err(error);
        }
        Ok(lease)
    }
    pub(crate) fn retire_if_unused(
        self: &Arc<Self>,
        lease: Arc<ServerLease>,
        state: &Arc<Mutex<crate::session::State>>,
    ) {
        let state = state.lock().expect("browser session");
        let used = state
            .bindings
            .values()
            .any(|b| Arc::ptr_eq(&b.resource, &lease) && !b.client.is_closed());
        if !used {
            self.retire_inner(lease, true);
        }
    }
    pub(crate) fn watch(
        self: &Arc<Self>,
        handle: String,
        client: Arc<crate::BrowserClient>,
        lease: Arc<ServerLease>,
        state: Arc<Mutex<crate::session::State>>,
    ) {
        use crate::BrowserTransport;
        let mut events = client.events();
        let manager = Arc::downgrade(self);
        tokio::spawn(async move {
            if !client.is_closed() {
                loop {
                    match events.recv().await {
                        Ok(event) if event["method"] == "Target.mcuUploadDiscarded" => {
                            if let (Some(manager), Some(ids)) =
                                (manager.upgrade(), event["params"]["ids"].as_array())
                            {
                                manager.uploads.discard_event(&handle, ids);
                            }
                        }
                        Ok(event) if event["method"] == "MacOSComputerUse.transportClosed" => break,
                        Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => {
                            if let Some(manager) = manager.upgrade() {
                                manager.uploads.cancel(Some(&handle));
                            }
                            if client.is_closed() {
                                break;
                            }
                        }
                        Err(_) => break,
                        Ok(_) => {}
                    }
                }
            }
            if let Some(manager) = manager.upgrade() {
                manager.uploads.cancel(Some(&handle));
                manager.retire_if_unused(lease, &state);
            }
        });
    }
    pub(crate) fn recheck(&self, lease: &ServerLease) -> Result<(), BrowserError> {
        let authority = self
            .authority
            .as_ref()
            .ok_or(BrowserError::Policy("browser_requires_connected_engine"))?;
        if lease
            .admission
            .lock()
            .expect("browser resource admission")
            .retired
        {
            return Err(BrowserError::Cancelled);
        }
        let status = authority.request(
            SessionResourceRequest::Reserve {
                resource_id: lease.recovery.lease.resource_id,
                kind: lease.recovery.kind,
                profile_path: lease.recovery.profile_path.clone(),
                upload_root: lease.recovery.upload_root.clone(),
            },
            false,
        )?;
        if status.phase != SessionResourcePhase::Reserved
            || status.parent_closing
            || status.owner_exited
        {
            return Err(BrowserError::Cancelled);
        }
        Ok(())
    }
    pub(crate) fn retire_all(self: &Arc<Self>) {
        let leases = std::mem::take(&mut *self.active.lock().expect("browser resources"));
        for lease in leases.into_values() {
            self.retire(lease);
        }
    }
    pub(crate) fn retire(self: &Arc<Self>, lease: Arc<ServerLease>) {
        self.retire_inner(lease, false);
    }
    fn retire_inner(self: &Arc<Self>, lease: Arc<ServerLease>, only_if_idle: bool) {
        {
            let mut a = lease.admission.lock().expect("browser resource admission");
            if a.retired || (only_if_idle && a.writers != 0) {
                return;
            }
            a.retired = true;
        }
        self.active
            .lock()
            .expect("browser resources")
            .retain(|_, active| !Arc::ptr_eq(active, &lease));
        {
            let mut retired = self.retired.lock().expect("retired browser resources");
            retired.retain(|l| !l.complete.load(Ordering::Acquire));
            retired.push(lease.clone());
        }
        self.uploads
            .cancel_resource(lease.recovery.lease.resource_id);
        if let Some(path) = lease.recovery.profile_path.as_deref() {
            crate::isolated_cleanup::externally_started(path);
        }
        self.jobs.fetch_add(1, Ordering::AcqRel);
        let job = Job(self.clone());
        let runtime = self.runtime.lock().expect("resource runtime").clone();
        let Some(runtime) = runtime else {
            lease.failed.store(true, Ordering::Release);
            drop(job);
            return;
        };
        runtime.spawn(async move {
            let _job = job;
            let manager = &_job.0;
            let until = Instant::now() + Duration::from_secs(20);
            loop {
                let writers = lease
                    .admission
                    .lock()
                    .expect("browser resource admission")
                    .writers;
                if writers == 0 && !manager.uploads.cleanup_busy() {
                    break;
                }
                if Instant::now() >= until {
                    lease.failed.store(true, Ordering::Release);
                    return;
                }
                tokio::time::sleep(Duration::from_millis(25)).await;
            }
            let Some(authority) = manager.authority.clone() else {
                lease.failed.store(true, Ordering::Release);
                return;
            };
            while Instant::now() < until {
                let auth = authority.clone();
                let resource = lease.recovery.lease.clone();
                let result = tokio::task::spawn_blocking(move || {
                    auth.request(
                        SessionResourceRequest::Close {
                            resource_id: resource.resource_id,
                            lease_token: resource.lease_token,
                        },
                        false,
                    )
                })
                .await;
                match result {
                    Ok(Ok(status)) if status.phase == SessionResourcePhase::Released => {
                        manager
                            .uploads
                            .clear_resource(lease.recovery.lease.resource_id);
                        lease.complete.store(true, Ordering::Release);
                        if let Some(path) = lease.recovery.profile_path.as_deref() {
                            crate::isolated_cleanup::externally_finished(path);
                        }
                        return;
                    }
                    Ok(Ok(_)) => {}
                    _ => {
                        lease.failed.store(true, Ordering::Release);
                        return;
                    }
                }
                let endpoint = lease.endpoint.lock().expect("resource endpoint").clone();
                if let Some(endpoint) = endpoint {
                    let _ = notify(&endpoint, &lease.recovery).await;
                }
                tokio::time::sleep(Duration::from_millis(100)).await;
            }
            lease.failed.store(true, Ordering::Release);
        });
    }
    async fn refresh(&self, lease: Arc<ServerLease>) {
        let Some(authority) = self.authority.clone() else {
            return;
        };
        let recovery = lease.recovery.clone();
        let response = tokio::task::spawn_blocking(move || {
            authority.request(
                SessionResourceRequest::Close {
                    resource_id: recovery.lease.resource_id,
                    lease_token: recovery.lease.lease_token,
                },
                false,
            )
        })
        .await;
        if matches!(response,Ok(Ok(ref s))if s.phase==SessionResourcePhase::Released) {
            self.uploads
                .clear_resource(lease.recovery.lease.resource_id);
            lease.complete.store(true, Ordering::Release);
            lease.failed.store(false, Ordering::Release);
            if let Some(path) = lease.recovery.profile_path.as_deref() {
                crate::isolated_cleanup::externally_finished(path);
            }
        }
    }
    pub(crate) fn state(&self) -> Value {
        let active = self.active.lock().expect("browser resources").len();
        let retired = self.retired.lock().expect("retired browser resources");
        json!({"browserResources":active,"resourceCleanupJobs":self.jobs.load(Ordering::Acquire),"resourceCleanupFailed":retired.iter().filter(|l|l.failed.load(Ordering::Acquire)&&!l.complete.load(Ordering::Acquire)).count(),"resourceCleanupPending":retired.iter().filter(|l|!l.complete.load(Ordering::Acquire)).count()})
    }
    pub(crate) fn busy(&self) -> bool {
        self.jobs.load(Ordering::Acquire) > 0
            || self
                .retired
                .lock()
                .expect("retired browser resources")
                .iter()
                .any(|l| !l.complete.load(Ordering::Acquire))
    }
    pub(crate) async fn wait(&self, timeout: Duration) -> Result<(), BrowserError> {
        let until = Instant::now() + timeout;
        while self.busy() {
            let failed = self
                .retired
                .lock()
                .expect("retired browser resources")
                .iter()
                .filter(|lease| {
                    lease.failed.load(Ordering::Acquire) && !lease.complete.load(Ordering::Acquire)
                })
                .cloned()
                .collect::<Vec<_>>();
            for lease in failed {
                self.refresh(lease).await;
            }
            if Instant::now() >= until {
                return Err(BrowserError::Uncertain(
                    "independent browser cleanup has not been acknowledged".into(),
                ));
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
        Ok(())
    }
}
pub(crate) async fn notify(
    endpoint: &BrowserEndpoint,
    recovery: &SessionResourceRecovery,
) -> Result<(), BrowserError> {
    use base64::Engine;
    let encoded = base64::engine::general_purpose::STANDARD
        .encode(serde_json::to_vec(recovery).map_err(|_| crate::artifact::error())?);
    let mut socket = tokio::net::TcpStream::connect(("127.0.0.1", endpoint.port))
        .await
        .map_err(|_| crate::artifact::error())?;
    let request = format!(
        "GET /resource-cleanup HTTP/1.1\r\nHost: 127.0.0.1\r\nAuthorization: Bearer {}\r\nx-macos-computer-use-resource: {}\r\nConnection: close\r\n\r\n",
        endpoint.token, encoded
    );
    socket
        .write_all(request.as_bytes())
        .await
        .map_err(|_| crate::artifact::error())?;
    let mut reply = Vec::new();
    tokio::time::timeout(
        Duration::from_secs(2),
        (&mut socket).take(4096).read_to_end(&mut reply),
    )
    .await
    .map_err(|_| crate::artifact::error())?
    .map_err(|_| crate::artifact::error())?;
    if !reply.starts_with(b"HTTP/1.1 200 ") {
        return Err(crate::artifact::error());
    }
    Ok(())
}
