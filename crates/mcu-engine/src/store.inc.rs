#[derive(Clone)]
struct StoredObservation {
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
}
struct ObservationStore {
    ttl: Duration,
    active: HashMap<String, StoredObservation>,
    active_order: VecDeque<String>,
    retired: HashMap<String, Instant>,
    retired_order: VecDeque<String>,
}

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

    fn insert(&mut self, id: String, observation: &Observation, options: ObserveOptions) {
        self.prune();
        let pid = observation.app.pid;
        let replaced = self
            .active
            .iter()
            .filter_map(|(key, value)| (value.app.pid == pid).then_some(key.clone()))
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
        self.active.insert(
            id,
            StoredObservation {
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
                selector_tree_complete: !observation.truncated
                    && !observation.truncated_by_time
                    && observation.app_unresponsive.is_none(),
            },
        );
    }

    fn get(&mut self, id: &str) -> Result<StoredObservation, EngineError> {
        self.prune();
        self.active
            .get(id)
            .cloned()
            .ok_or(EngineError::StaleObservation)
    }

    fn consume(&mut self, id: &str) -> bool {
        self.prune();
        if self.active.contains_key(id) {
            self.retire(id);
            true
        } else {
            false
        }
    }

    /// A batch consumes its public authority once and keeps a private, one-use authority for
    /// the first step. Later steps use the successor returned by the preceding native action.
    fn begin_sequence(&mut self, id: &str) -> Result<String, EngineError> {
        let stored = self.get(id)?;
        self.retire(id);
        let private_id = Uuid::new_v4().to_string();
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
        while self.retired.len() > MAX_RETIRED_OBSERVATIONS {
            let Some(oldest) = self.retired_order.pop_front() else {
                break;
            };
            self.retired.remove(&oldest);
        }
    }

    fn retire(&mut self, id: &str) {
        if self.active.remove(id).is_some() {
            self.active_order.retain(|entry| entry != id);
            self.retired.insert(id.to_string(), Instant::now());
            self.retired_order.push_back(id.to_string());
        }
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
