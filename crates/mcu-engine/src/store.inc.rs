#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum ObservationAuthorityKind {
    Observation,
    Capture,
}

#[derive(Clone)]
struct StoredObservation {
    owner_session: String,
    publicly_exposed: bool,
    // A batch body shows this AX ID beside its paired capture; only that ACK may publish it.
    paired_public: bool,
    freshness_generation: u64,
    authority_family: String,
    authority_kind: ObservationAuthorityKind,
    authority_mode: ObservationAuthorityMode,
    capture_space: Option<(u32, u32)>,
    created: Instant,
    app: RunningApplication,
    options: ObserveOptions,
    intervention: InterventionStatus,
    elements: Vec<ObservedElement>,
    selector_tree_complete: bool,
    windows: Vec<ObservedWindow>,
    coordinate_target: Option<compatibility_input::CoordinateAuthority>,
    click_key: Option<String>,
    background_modifier: BackgroundModifier,
    structural_scroll_target:Option<String>,
    allow_unnamed_focused:bool,
    // Private resize refreshes recheck their live owner window before input.
    batch_resize_window_check: bool,
}
// Identity fields are bounded metadata, not a launch or provenance claim.
const MAX_RETIRED_APP_IDENTITY_FIELD_BYTES: usize = 1024;
struct RetiredAppIdentity {
    name: String,
    bundle_id: Option<String>,
}
impl RetiredAppIdentity {
    fn from_app(app: &RunningApplication) -> Option<Self> {
        if app.name.len() > MAX_RETIRED_APP_IDENTITY_FIELD_BYTES
            || app.bundle_id.as_ref().is_some_and(|id| id.len() > MAX_RETIRED_APP_IDENTITY_FIELD_BYTES)
            || (app.name.trim().is_empty()
                && app.bundle_id.as_deref().is_none_or(|id| id.trim().is_empty()))
        {
            return None;
        }
        Some(Self { name: app.name.clone(), bundle_id: app.bundle_id.clone() })
    }
    fn matches(&self, app: &RunningApplication) -> bool {
        self.name == app.name && self.bundle_id == app.bundle_id
    }
}
struct RetiredObservation {
    _retired_at: Instant,
    owner_session: String,
    app_pid: i32,
    app_identity: Option<RetiredAppIdentity>,
    publicly_exposed: bool,
    published_replacement: Option<String>,
}
impl RetiredObservation {
    fn matches_app(&self, app: &RunningApplication) -> bool {
        self.app_pid == app.pid && self.app_identity.as_ref().is_some_and(|id| id.matches(app))
    }
}

// A transient diagnostic snapshot: never stores elements or creates authority.
struct PublishedReplacement {
    app: RunningApplication,
    intervention: InterventionStatus,
    created: Instant,
    freshness_generation: u64,
}

struct AbandonedFamily {
    pid: i32,
    ids: Vec<String>,
    family: Option<String>,
}

enum StaleGuidance {
    Unknown,
    Known,
    PublishedReplacement(String, PublishedReplacement),
}

struct ObservationStore {
    ttl: Duration,
    active: HashMap<String, StoredObservation>,
    active_order: VecDeque<String>,
    retired: HashMap<String, RetiredObservation>,
    retired_order: VecDeque<String>,
}

include!("store_input_authority.inc.rs");

impl ObservationStore {
    fn new(ttl: Duration) -> Self {
        Self {
            ttl,
            active: HashMap::new(),
            active_order: VecDeque::new(),
            retired: HashMap::new(),
            retired_order: VecDeque::new(),
        }
    }

    fn insert(&mut self, id: String, observation: &Observation, options: ObserveOptions, owner_session: &str, freshness_generation: u64) {
        self.prune();
        let pid = observation.app.pid;
        // A newer look replaces only this session's older look of the app. Another session's
        // authority is never revoked by a read; cross-session actions are fenced by the shared
        // freshness generation, intervention stamps and dispatch-time target revalidation.
        let replaced = self
            .active
            .iter()
            .filter_map(|(key, value)| {
                (value.app.pid == pid && value.owner_session == owner_session)
                    .then_some(key.clone())
            })
            .collect::<Vec<_>>();
        for old in replaced {
            self.retire(&old);
        }
        while self.active.len() >= MAX_ACTIVE_OBSERVATIONS {
            let Some(oldest) = self.active_order.pop_front() else {
                break;
            };
            self.retire(&oldest);
        }
        self.active_order.push_back(id.clone());
        let authority_family = id.clone();
        self.active.insert(
            id,
            StoredObservation {
                owner_session: owner_session.to_owned(),
                publicly_exposed: false,
                paired_public: false,
                freshness_generation,
                authority_family,
                authority_kind: ObservationAuthorityKind::Observation,
                authority_mode: observation.authority_mode,
                capture_space: None,
                created: Instant::now(),
                app: observation.app.clone(),
                options,
                intervention: observation.intervention.clone(),
                elements: observation.elements.clone(),
                windows: observation.windows.clone(),
                coordinate_target: None,
                click_key: None,
                background_modifier: BackgroundModifier::Auto,
                structural_scroll_target:None,
                allow_unnamed_focused:false,
                batch_resize_window_check:false,
                selector_tree_complete: !observation.truncated
                    && !observation.truncated_by_time
                    && observation.app_unresponsive.is_none(),
            },
        );
    }

    fn mark_batch_resize_window_check(&mut self, id: &str, owner: &str) -> Result<(), EngineError> {
        let row = self.active.get_mut(id).ok_or(EngineError::StaleObservation)?;
        if row.owner_session != owner || row.authority_kind != ObservationAuthorityKind::Observation {
            return Err(EngineError::StaleObservation);
        }
        row.batch_resize_window_check = true;
        Ok(())
    }

    fn get(&mut self, id: &str) -> Result<StoredObservation, EngineError> {
        self.prune();
        let stored = self.active
            .get(id)
            .cloned()
            .ok_or(EngineError::StaleObservation)?;
        if stored.authority_kind == ObservationAuthorityKind::Capture {
            return Err(EngineError::StaleObservation);
        }
        Ok(stored)
    }

    /// Only pixel-coordinate paths may request the private AX state of a capture ID.
    fn get_for_pixel(&mut self, id: &str, owner_session: &str) -> Result<StoredObservation, EngineError> {
        self.prune();
        let stored = self.active.get(id).cloned().ok_or(EngineError::StaleObservation)?;
        if stored.owner_session != owner_session {
            return Err(EngineError::StaleObservation);
        }
        Ok(stored)
    }

    fn mark_capture_only(&mut self, id: &str, owner_session: &str, size: (u32, u32)) -> Result<(), EngineError> {
        self.prune();
        let stored = self.active.get_mut(id).ok_or(EngineError::StaleObservation)?;
        if stored.owner_session != owner_session
            || stored.authority_kind != ObservationAuthorityKind::Observation
        {
            return Err(EngineError::StaleObservation);
        }
        stored.authority_kind = ObservationAuthorityKind::Capture;
        stored.publicly_exposed = false;
        stored.capture_space = Some(size);
        Ok(())
    }

    fn consume(&mut self, id: &str, owner_session: &str) -> bool {
        self.prune();
        if self.active.get(id).is_some_and(|stored| stored.owner_session == owner_session) {
            self.retire(id);
            true
        } else {
            false
        }
    }

    /// Retire one exact owner-bound family and clear its public marks, so a stale hint can never
    /// name it. A row that is already retired still reports its PID and ID for look rollback.
    fn abandon_family(&mut self, id: &str, owner_session: &str) -> Option<AbandonedFamily> {
        self.prune();
        let abandoned = if let Some(row) = self.active.get(id) {
            if row.owner_session != owner_session {
                return None;
            }
            let family = row.authority_family.clone();
            let pid = row.app.pid;
            let ids = self.active.iter()
                .filter(|(_, value)| value.authority_family == family)
                .map(|(member, _)| member.clone())
                .collect();
            self.retire(id);
            AbandonedFamily { pid, ids, family: Some(family) }
        } else {
            let row = self.retired.get(id).filter(|row| row.owner_session == owner_session)?;
            AbandonedFamily { pid: row.app_pid, ids: vec![id.to_owned()], family: None }
        };
        for member in &abandoned.ids {
            if let Some(row) = self.retired.get_mut(member) {
                row.publicly_exposed = false;
                row.published_replacement = None;
            }
        }
        Some(abandoned)
    }

    /// Attach a pixel-only alias to a paired AX look without duplicating the visual capture.
    /// Both records share the same creation time, owner and one-use authority family.
    fn add_capture_alias(&mut self, id: &str, alias: String, owner_session: &str, size: (u32, u32)) -> Result<(), EngineError> {
        let original = self.get(id)?;
        if original.owner_session != owner_session {
            return Err(EngineError::StaleObservation);
        }
        if alias == id || self.active.contains_key(&alias) || self.retired.contains_key(&alias) {
            return Err(EngineError::StaleObservation);
        }
        if self.active.len() >= MAX_ACTIVE_OBSERVATIONS {
            let oldest = self.active_order.iter().find(|candidate| {
                self.active.get(*candidate).is_some_and(|value| {
                    value.authority_family != original.authority_family
                })
            }).cloned().ok_or(EngineError::StaleObservation)?;
            self.retire(&oldest);
        }
        let source = self.active.get(id).ok_or(EngineError::StaleObservation)?;
        if source.owner_session != owner_session
            || source.authority_family != original.authority_family
            || source.authority_kind != ObservationAuthorityKind::Observation
        {
            return Err(EngineError::StaleObservation);
        }
        let mut capture = original;
        capture.authority_kind = ObservationAuthorityKind::Capture;
        capture.publicly_exposed = false;
        capture.paired_public = false;
        capture.capture_space = Some(size);
        self.active_order.push_back(alias.clone());
        self.active.insert(alias, capture);
        Ok(())
    }

    /// A batch consumes its public authority once and keeps a private, one-use authority for
    /// the first step. Later steps use the successor returned by the preceding native action.
    fn begin_sequence(&mut self, id: &str, owner_session: &str) -> Result<String, EngineError> {
        let mut stored = self.get(id)?;
        if stored.owner_session != owner_session {
            return Err(EngineError::StaleObservation);
        }
        self.retire(id);
        let private_id = Uuid::new_v4().to_string();
        stored.authority_family = private_id.clone();
        stored.publicly_exposed = false;
        stored.paired_public = false;
        self.active_order.push_back(private_id.clone());
        self.active.insert(private_id.clone(), stored);
        Ok(private_id)
    }

    fn prune(&mut self) {
        let now = Instant::now();
        let expired = self
            .active
            .iter()
            .filter_map(|(id, value)| {
                (now.saturating_duration_since(value.created) >= self.ttl).then_some(id.clone())
            })
            .collect::<Vec<_>>();
        for id in expired {
            self.retire(&id);
        }
        self.trim_retired();
    }

    fn trim_retired(&mut self) {
        while self.retired.len() > MAX_RETIRED_OBSERVATIONS {
            let Some(oldest) = self.retired_order.pop_front() else {
                break;
            };
            self.retired.remove(&oldest);
        }
    }

    /// A batch result shows this AX ID beside its paired capture, so the server's acceptance of
    /// that capture also covers this ID. It only selects a row for guidance; it grants nothing.
    fn mark_paired_public(&mut self, id: &str, owner_session: &str) {
        if let Some(row) = self.active.get_mut(id).filter(|row| {
            row.owner_session == owner_session
                && row.authority_kind == ObservationAuthorityKind::Observation
        }) {
            row.paired_public = true;
        }
    }

    /// Called only after the exact ID has passed the server's publication acknowledgement.
    /// A capture ACK marks that capture as exposed, but never publishes a private AX tree. The
    /// one exception is an AX row a batch result showed beside this capture (mark_paired_public).
    fn mark_published(&mut self, id: &str, owner_session: &str) {
        let Some(stored) = self.active.get_mut(id).filter(|row| row.owner_session == owner_session) else {
            return;
        };
        stored.publicly_exposed = true;
        let published = if stored.authority_kind == ObservationAuthorityKind::Observation {
            id.to_owned()
        } else {
            let family = stored.authority_family.clone();
            let Some((paired, row)) = self.active.iter_mut().find(|(_, row)| {
                row.paired_public
                    && row.authority_family == family
                    && row.owner_session == owner_session
                    && row.authority_kind == ObservationAuthorityKind::Observation
            }) else {
                return;
            };
            row.publicly_exposed = true;
            paired.clone()
        };
        let Some(app) = self.active.get(&published).map(|row| row.app.clone()) else {
            return;
        };
        for retired in self.retired.values_mut() {
            if retired.publicly_exposed && retired.owner_session == owner_session && retired.matches_app(&app) {
                retired.published_replacement = Some(published.clone());
            }
        }
    }

    /// Both IDs are live rows of one owner-bound authority family (an AX look and its capture).
    fn same_live_family(&self, first: &str, second: &str, owner_session: &str) -> bool {
        match (self.active.get(first), self.active.get(second)) {
            (Some(a), Some(b)) => {
                a.owner_session == owner_session
                    && b.owner_session == owner_session
                    && a.authority_family == b.authority_family
            }
            _ => false,
        }
    }

    fn stale_guidance(&mut self, id: &str, owner_session: &str) -> StaleGuidance {
        self.prune();
        if let Some(active) = self.active.get(id) {
            return if active.owner_session == owner_session && active.publicly_exposed {
                StaleGuidance::Known
            } else {
                StaleGuidance::Unknown
            };
        }
        let Some(old) = self.retired.get(id).filter(|row|
            row.owner_session == owner_session && row.publicly_exposed
        ) else {
            return StaleGuidance::Unknown;
        };
        let Some(replacement) = old.published_replacement.as_ref() else {
            return StaleGuidance::Known;
        };
        match self.active.get(replacement) {
            Some(current) if current.owner_session == owner_session
                && old.matches_app(&current.app)
                && current.publicly_exposed
                && current.authority_kind == ObservationAuthorityKind::Observation =>
                    StaleGuidance::PublishedReplacement(replacement.clone(), PublishedReplacement {
                        app: current.app.clone(),
                        intervention: current.intervention.clone(),
                        created: current.created,
                        freshness_generation: current.freshness_generation,
                    }),
            _ => StaleGuidance::Known,
        }
    }

    fn forget_session(&mut self, owner_session: &str) {
        self.active.retain(|_, row| row.owner_session != owner_session);
        let active = &self.active;
        self.active_order.retain(|id| active.contains_key(id));
        self.retired.retain(|_, row| row.owner_session != owner_session);
        let retired = &self.retired;
        self.retired_order.retain(|id| retired.contains_key(id));
    }

    fn retire(&mut self, id: &str) {
        let Some(family) = self.active.get(id).map(|value| value.authority_family.clone()) else {
            return;
        };
        let ids = self.active.iter().filter_map(|(id, value)| {
            (value.authority_family == family).then_some(id.clone())
        }).collect::<Vec<_>>();
        for id in ids {
            let Some(stored) = self.active.remove(&id) else { continue; };
            self.active_order.retain(|entry| entry != &id);
            self.retired.insert(id.clone(), RetiredObservation {
                _retired_at: Instant::now(),
                owner_session: stored.owner_session,
                app_pid: stored.app.pid,
                app_identity: RetiredAppIdentity::from_app(&stored.app),
                publicly_exposed: stored.publicly_exposed,
                published_replacement: None,
            });
            self.retired_order.push_back(id);
        }
        self.trim_retired();
    }

    fn retire_app(&mut self,pid:i32){
        let ids=self.active.iter().filter(|(_,observation)|observation.app.pid==pid).map(|(id,_)|id.clone()).collect::<Vec<_>>();
        for id in ids{self.retire(&id);}
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ActivationPolicy {
    Regular,
    Accessory,
}
