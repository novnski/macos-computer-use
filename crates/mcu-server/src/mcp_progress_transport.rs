//! Session-scoped progress-token ownership around the official rmcp stdio transport.
use rmcp::{
    RoleServer,
    model::{
        ClientNotification, ClientRequest, JsonRpcMessage, ProgressToken, RequestId,
        ServerNotification,
    },
    service::{RxJsonRpcMessage, TxJsonRpcMessage},
    transport::Transport,
};
use sha2::{Digest, Sha256};
use std::{
    collections::{HashMap, HashSet, VecDeque},
    io,
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, AtomicU8, AtomicUsize, Ordering},
    },
};
use tokio_util::sync::CancellationToken;

type Key = [u8; 32];

fn key(id: &RequestId) -> Key {
    let mut digest = Sha256::new();
    match id {
        rmcp::model::NumberOrString::Number(value) => {
            digest.update(b"n");
            digest.update(value.to_be_bytes());
        }
        rmcp::model::NumberOrString::String(value) => {
            digest.update(b"s");
            digest.update(value.as_bytes());
        }
    }
    digest.finalize().into()
}

#[derive(Default)]
struct Entry {
    token: Option<ProgressToken>,
    note: Option<Arc<ProgressTicket>>,
    handler_done: bool,
    terminal_started: bool,
    cancelled: bool,
}

const NOTE_PENDING: u8 = 0;
const NOTE_STARTING: u8 = 1;
const NOTE_PARTIAL: u8 = 2;
const NOTE_DROPPED: u8 = 3;
const NOTE_FINISHED: u8 = 4;

pub(super) struct ProgressTicket {
    state: AtomicU8,
    seen: AtomicBool,
    expected: Mutex<Option<Vec<u8>>>,
    start_lock: Mutex<()>,
    changed: tokio::sync::Notify,
}
impl ProgressTicket {
    fn new() -> Self {
        Self {
            state: AtomicU8::new(NOTE_PENDING),
            seen: AtomicBool::new(false),
            expected: Mutex::new(None),
            start_lock: Mutex::new(()),
            changed: tokio::sync::Notify::new(),
        }
    }
    fn seen(&self, mut expected: Vec<u8>) -> bool {
        expected.push(b'\n');
        if expected.len() > 4096 {
            return false;
        }
        let Ok(mut value) = self.expected.lock() else {
            return false;
        };
        *value = Some(expected);
        self.seen.store(true, Ordering::Release);
        self.changed.notify_waiters();
        true
    }
    fn seen_without_frame(&self) {
        self.seen.store(true, Ordering::Release);
        self.changed.notify_waiters();
    }
    pub fn is_suppressed(&self) -> bool {
        self.state.load(Ordering::Acquire) == NOTE_DROPPED
    }
    fn complete(&self) -> bool {
        matches!(
            self.state.load(Ordering::Acquire),
            NOTE_DROPPED | NOTE_FINISHED
        )
    }
    pub fn matches(&self, bytes: &[u8]) -> Option<usize> {
        let value = self.expected.lock().ok()?;
        let expected = value.as_ref()?;
        bytes.starts_with(expected).then_some(expected.len())
    }
    pub fn start(&self) -> Result<bool, ()> {
        match self.state.compare_exchange(
            NOTE_PENDING,
            NOTE_STARTING,
            Ordering::AcqRel,
            Ordering::Acquire,
        ) {
            Ok(_) => Ok(true),
            Err(NOTE_DROPPED) => Ok(false),
            Err(_) => Err(()),
        }
    }
    pub fn start_guard(&self) -> Option<std::sync::MutexGuard<'_, ()>> {
        self.start_lock.lock().ok()
    }
    fn cancel(&self) -> bool {
        let Some(_guard) = self.start_guard() else {
            return false;
        };
        let _ = self.suppress();
        true
    }
    pub fn dropped(&self) {
        self.state.store(NOTE_DROPPED, Ordering::Release);
        self.changed.notify_waiters();
    }
    pub fn partial(&self) {
        self.state.store(NOTE_PARTIAL, Ordering::Release);
        self.changed.notify_waiters();
    }
    pub fn finished(&self) {
        self.state.store(NOTE_FINISHED, Ordering::Release);
        self.changed.notify_waiters();
    }
    pub fn suppress(&self) -> Option<bool> {
        match self.state.compare_exchange(
            NOTE_PENDING,
            NOTE_DROPPED,
            Ordering::AcqRel,
            Ordering::Acquire,
        ) {
            Ok(_) => {
                self.changed.notify_waiters();
                Some(true)
            }
            Err(NOTE_DROPPED) => Some(true),
            Err(NOTE_FINISHED) => Some(false),
            Err(_) => None,
        }
    }
    pub async fn wait_seen(&self) -> bool {
        loop {
            let notified = self.changed.notified();
            if self.seen.load(Ordering::Acquire) {
                return true;
            }
            notified.await;
        }
    }
}

tokio::task_local! { static WRITING_PROGRESS: Arc<ProgressTicket>; }
tokio::task_local! { static CELL_TURN: Mutex<Option<CellTurn>>; }

/// Runs a cell handler holding its turn; the turn passes on at queueing or when this ends.
pub(super) async fn with_cell_turn<F: std::future::Future>(
    turn: Option<CellTurn>,
    handler: F,
) -> F::Output {
    CELL_TURN.scope(Mutex::new(turn), handler).await
}

/// Called once the cell is queued with its isolate.
pub(super) fn pass_cell_turn() {
    let turn = CELL_TURN.try_with(|slot| {
        slot.lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .take()
    });
    drop(turn);
}
pub(super) fn writing_progress() -> Option<Arc<ProgressTicket>> {
    WRITING_PROGRESS.try_with(Clone::clone).ok()
}

#[derive(Default)]
pub(super) struct WriteGate {
    serial: Arc<tokio::sync::Mutex<()>>,
    priority: AtomicUsize,
}
struct Priority(Arc<WriteGate>);
impl Priority {
    fn new(gate: Arc<WriteGate>) -> Self {
        gate.priority.fetch_add(1, Ordering::AcqRel);
        Self(gate)
    }
}
impl Drop for Priority {
    fn drop(&mut self) {
        self.0.priority.fetch_sub(1, Ordering::AcqRel);
    }
}
#[derive(Default)]
struct State {
    ids: HashMap<Key, Entry>,
    tokens: HashSet<ProgressToken>,
    // JavaScript cell requests in arrival order (docs/features/rust-javascript-runtime.md).
    cells: VecDeque<Key>,
}
#[derive(Default)]
pub(super) struct ProgressRegistry(Mutex<State>, tokio::sync::Notify);

/// A cell request's place at the front of its connection's order. Dropping it passes the turn
/// to the next cell, so every early return releases it.
pub(super) struct CellTurn {
    registry: Arc<ProgressRegistry>,
    id: Key,
}
impl Drop for CellTurn {
    fn drop(&mut self) {
        self.registry.cell_left(self.id);
    }
}

fn is_cell(request: &ClientRequest) -> bool {
    matches!(request, ClientRequest::CallToolRequest(call)
        if call.params.name == "js" || call.params.name == "mcu_rust_js")
}

impl ProgressRegistry {
    fn cell_arrived(&self, id: &RequestId) {
        if let Ok(mut state) = self.0.lock() {
            state.cells.push_back(key(id));
        }
    }

    fn cell_left(&self, id: Key) {
        if let Ok(mut state) = self.0.lock()
            && let Some(index) = state.cells.iter().position(|cell| *cell == id)
        {
            state.cells.remove(index);
            drop(state);
            self.1.notify_waiters();
        }
    }

    /// Waits until this request is its connection's oldest recorded cell. A request the
    /// transport never recorded is not ordered. A cancelled or dropped wait leaves the order.
    pub(super) async fn cell_turn(
        self: &Arc<Self>,
        id: &RequestId,
        cancellation: &CancellationToken,
    ) -> Option<CellTurn> {
        // Removes this request from the order on every exit except handing it back as the turn.
        let place = CellTurn {
            registry: self.clone(),
            id: key(id),
        };
        loop {
            let changed = self.1.notified();
            tokio::pin!(changed);
            changed.as_mut().enable();
            {
                let state = self.0.lock().ok()?;
                if !state.cells.contains(&place.id) {
                    return None;
                }
                if state.cells.front() == Some(&place.id) {
                    drop(state);
                    return Some(place);
                }
            }
            tokio::select! {
                () = &mut changed => {}
                () = cancellation.cancelled() => return None,
            }
        }
    }

    fn begin(&self, id: &RequestId) -> bool {
        let Ok(mut state) = self.0.lock() else {
            return false;
        };
        let id = key(id);
        if state.ids.len() >= 1024 || state.ids.contains_key(&id) {
            return false;
        }
        state.ids.insert(id, Entry::default());
        true
    }

    pub(super) fn reserve(
        self: &Arc<Self>,
        id: &RequestId,
        token: ProgressToken,
        abort: CancellationToken,
        lifetime: CancellationToken,
    ) -> Option<ProgressReservation> {
        if matches!(&token.0, rmcp::model::NumberOrString::String(value) if value.len() > 256) {
            return None;
        }
        let id = key(id);
        let mut state = self.0.lock().ok()?;
        if state.tokens.len() >= 256
            || state.tokens.contains(&token)
            || state
                .ids
                .get(&id)
                .is_none_or(|entry| entry.cancelled || entry.token.is_some())
        {
            return None;
        }
        state.ids.get_mut(&id)?.token = Some(token.clone());
        state.tokens.insert(token.clone());
        drop(state);
        Some(ProgressReservation {
            registry: self.clone(),
            id,
            token,
            abort,
            lifetime,
            handed_off: false,
            notifying: false,
        })
    }

    fn release_token(state: &mut State, id: Key) {
        let token = state.ids.get_mut(&id).and_then(|entry| entry.token.take());
        if let Some(token) = token {
            state.tokens.remove(&token);
        }
    }

    fn cancel(&self, id: &RequestId) -> Result<bool, ()> {
        let Ok(mut state) = self.0.lock() else {
            return Err(());
        };
        let id = key(id);
        let found = state.ids.contains_key(&id);
        let release = if let Some(entry) = state.ids.get_mut(&id) {
            entry.cancelled = true;
            if entry.note.as_ref().is_some_and(|ticket| !ticket.cancel()) {
                return Err(());
            }
            entry.handler_done && !entry.terminal_started
        } else {
            false
        };
        if release {
            Self::release_token(&mut state, id);
        }
        // Keep cancelled request-ID tombstones until session close: rmcp may still discard a
        // late handler response by ID, so reusing that ID could misroute it to a later request.
        Ok(found)
    }

    fn handler_done(&self, id: Key, cancelled: bool) {
        let Ok(mut state) = self.0.lock() else { return };
        let release = if let Some(entry) = state.ids.get_mut(&id) {
            entry.handler_done = true;
            entry.cancelled |= cancelled;
            entry.cancelled && !entry.terminal_started
        } else {
            false
        };
        if release {
            Self::release_token(&mut state, id);
        }
    }

    fn start_note(&self, id: Key) -> Option<Arc<ProgressTicket>> {
        let mut state = self.0.lock().ok()?;
        let entry = state.ids.get_mut(&id)?;
        if entry.cancelled || entry.token.is_none() || entry.note.is_some() {
            return None;
        }
        let ticket = Arc::new(ProgressTicket::new());
        entry.note = Some(ticket.clone());
        Some(ticket)
    }
    fn clear_note(&self, id: Key) {
        if let Ok(mut state) = self.0.lock()
            && let Some(entry) = state.ids.get_mut(&id)
        {
            entry.note = None;
        }
    }
    fn ticket(&self, token: &ProgressToken) -> Option<Arc<ProgressTicket>> {
        let state = self.0.lock().ok()?;
        state
            .ids
            .values()
            .find(|entry| entry.token.as_ref() == Some(token))
            .and_then(|entry| entry.note.clone())
    }

    fn terminal_started(&self, id: &RequestId) {
        if let Ok(mut state) = self.0.lock()
            && let Some(entry) = state.ids.get_mut(&key(id))
        {
            entry.terminal_started = true;
        }
        // A cell whose handler never took its turn (an rmcp-level refusal) leaves here.
        self.cell_left(key(id));
    }

    fn terminal_done(&self, id: &RequestId) {
        if let Ok(mut state) = self.0.lock() {
            let id = key(id);
            Self::release_token(&mut state, id);
            state.ids.remove(&id);
        }
    }

    fn clear(&self) {
        if let Ok(mut state) = self.0.lock() {
            state.ids.clear();
            state.tokens.clear();
            state.cells.clear();
        }
        self.1.notify_waiters();
    }
}

pub(super) struct ProgressReservation {
    registry: Arc<ProgressRegistry>,
    id: Key,
    pub token: ProgressToken,
    abort: CancellationToken,
    lifetime: CancellationToken,
    handed_off: bool,
    notifying: bool,
}
impl ProgressReservation {
    pub fn notification_started(&mut self) -> Option<Arc<ProgressTicket>> {
        let ticket = self.registry.start_note(self.id)?;
        self.notifying = true;
        Some(ticket)
    }
    pub fn notification_finished(&mut self) {
        self.notifying = false;
        self.registry.clear_note(self.id);
    }
    pub fn handoff(mut self, cancelled: bool) {
        self.registry.handler_done(self.id, cancelled);
        self.handed_off = true;
    }
}
impl Drop for ProgressReservation {
    fn drop(&mut self) {
        if self.notifying {
            // An rmcp notification may already be queued. Prevent a terminal or a reused token
            // on this stream until the reactor-backed transport is closed.
            self.abort.cancel();
            self.lifetime.cancel();
        }
        if !self.handed_off {
            self.registry.handler_done(self.id, true);
        }
    }
}

/// Observe typed SDK messages only; serialization/framing remains owned by AsyncRwTransport.
pub(super) struct TrackedMcpTransport<T> {
    pub inner: T,
    pub registry: Arc<ProgressRegistry>,
    pub abort: CancellationToken,
    pub lifetime: CancellationToken,
    pub gate: Arc<WriteGate>,
    pub telemetry: mcu_telemetry::Telemetry,
}
impl<T> Transport<RoleServer> for TrackedMcpTransport<T>
where
    T: Transport<RoleServer, Error = io::Error>,
{
    type Error = io::Error;

    fn send(
        &mut self,
        item: TxJsonRpcMessage<RoleServer>,
    ) -> impl std::future::Future<Output = Result<(), Self::Error>> + Send + 'static {
        let progress = match &item {
            JsonRpcMessage::Notification(value) => match &value.notification {
                ServerNotification::ProgressNotification(note) => {
                    Some(note.params.progress_token.clone())
                }
                _ => None,
            },
            _ => None,
        };
        let ticket = progress
            .as_ref()
            .and_then(|token| self.registry.ticket(token));
        if let Some(ticket) = &ticket {
            let captured = match serde_json::to_vec(&item) {
                Ok(encoded) => ticket.seen(encoded),
                Err(_) => false,
            };
            if !captured {
                ticket.dropped();
                ticket.seen_without_frame();
            }
        }
        let id = match &item {
            JsonRpcMessage::Response(value) => Some(value.id.clone()),
            JsonRpcMessage::Error(value) => value.id.clone(),
            _ => None,
        };
        if let Some(id) = &id {
            self.registry.terminal_started(id);
        }
        let send = self.inner.send(item);
        let registry = self.registry.clone();
        let abort = self.abort.clone();
        let lifetime = self.lifetime.clone();
        let gate = self.gate.clone();
        let priority = progress.is_none().then(|| Priority::new(gate.clone()));
        async move {
            let result = if progress.is_some() {
                if let Some(ticket) = ticket {
                    if ticket.is_suppressed() || gate.priority.load(Ordering::Acquire) > 0 {
                        let _ = ticket.suppress();
                        Ok(())
                    } else if let Ok(_serial) = gate.serial.clone().try_lock_owned() {
                        if ticket.is_suppressed() || gate.priority.load(Ordering::Acquire) > 0 {
                            let _ = ticket.suppress();
                            Ok(())
                        } else {
                            let result = WRITING_PROGRESS.scope(ticket.clone(), send).await;
                            if result.is_ok() && !ticket.complete() {
                                // Exact SDK-encoded progress line was never observed at output.
                                abort.cancel();
                                lifetime.cancel();
                                Err(io::Error::other("progress frame did not reach its writer"))
                            } else {
                                result
                            }
                        }
                    } else {
                        let _ = ticket.suppress();
                        Ok(())
                    }
                } else {
                    Ok(())
                }
            } else {
                let _serial = gate.serial.clone().lock_owned().await;
                let result = send.await;
                drop(priority);
                result
            };
            if result.is_err() {
                abort.cancel();
                lifetime.cancel();
            }
            if let Some(id) = &id {
                registry.terminal_done(id);
            }
            result
        }
    }

    async fn receive(&mut self) -> Option<RxJsonRpcMessage<RoleServer>> {
        let message = self.inner.receive().await?;
        match &message {
            JsonRpcMessage::Request(request) if !self.registry.begin(&request.id) => {
                // Duplicate active IDs can misroute a late reply; close before admitting it.
                self.abort.cancel();
                self.lifetime.cancel();
                return None;
            }
            // Requests arrive here in order, so this is the cell order handlers must keep.
            JsonRpcMessage::Request(request) if is_cell(&request.request) => {
                self.registry.cell_arrived(&request.id);
            }
            JsonRpcMessage::Notification(notification) => {
                if let ClientNotification::CancelledNotification(cancelled) =
                    &notification.notification
                    && let Some(id) = &cancelled.params.request_id
                {
                    match self.registry.cancel(id) {
                        Ok(true) => self
                            .telemetry
                            .event(
                                mcu_telemetry::Level::Debug,
                                "mcp_progress_cancel_observed",
                                None,
                            )
                            .emit(),
                        Ok(false) => {}
                        Err(()) => {
                            self.abort.cancel();
                            self.lifetime.cancel();
                            return None;
                        }
                    }
                }
            }
            _ => {}
        }
        Some(message)
    }

    async fn close(&mut self) -> Result<(), Self::Error> {
        let result = self.inner.close().await;
        self.registry.clear();
        result
    }
}
