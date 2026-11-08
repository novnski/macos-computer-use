//! HID idle counters and the verified-VM lease counter trace for foreground leases.
use super::*;

/// True only in the verified private VM. Diagnostics behind this gate report IDs, counts, codes
/// and geometry deltas, never titles, values or text.
pub(crate) fn private_vm_diagnostics() -> bool {
    std::env::var("MACOS_COMPUTER_USE_E2E_VM").as_deref() == Ok("1")
        && crate::private_engine_configuration()
            .ok()
            .flatten()
            .is_some()
}

pub(super) const LEASE_TRACE_ROWS: usize = 16;
pub(super) const LEASE_TRACE_INPUT_TYPES: [u32; 16] =
    [1, 2, 3, 4, 5, 6, 7, 10, 11, 12, 22, 23, 24, 25, 26, 27];

#[derive(Clone, Copy, PartialEq)]
pub(super) struct HidCounters {
    all: u32,
    null: u32,
    input: u32,
}

impl HidCounters {
    pub(super) fn read() -> Self {
        Self {
            all: hid_counter(u32::MAX),
            null: hid_counter(0),
            input: LEASE_TRACE_INPUT_TYPES
                .iter()
                .fold(0_u32, |sum, event_type| {
                    sum.wrapping_add(hid_counter(*event_type))
                }),
        }
    }
}

/// Places a hardware-generation change among the lease's phases and checkpoints for the VM run.
/// It reads the guard's public counter and never feeds, rebases or relaxes any decision.
pub(super) struct LeaseCounterTrace {
    started: std::time::Instant,
    rows: Vec<(String, u128, HidCounters)>,
    last: Option<(String, u128, HidCounters)>,
    checkpoints: u32,
    dropped: u32,
}

impl LeaseCounterTrace {
    pub(super) fn for_verified_vm() -> Option<Mutex<Self>> {
        private_vm_diagnostics().then(|| {
            Mutex::new(Self {
                started: std::time::Instant::now(),
                rows: Vec::with_capacity(LEASE_TRACE_ROWS),
                last: None,
                checkpoints: 0,
                dropped: 0,
            })
        })
    }

    pub(super) fn push(&mut self, row: (String, u128, HidCounters)) {
        if self.rows.len() < LEASE_TRACE_ROWS {
            self.rows.push(row);
        } else {
            self.dropped = self.dropped.saturating_add(1);
        }
    }

    pub(super) fn mark(&mut self, phase: &str) {
        let row = (
            phase.to_string(),
            self.started.elapsed().as_millis(),
            HidCounters::read(),
        );
        self.push(row.clone());
        self.last = Some(row);
    }

    /// Unchanged checkpoints only count. A change records the samples on both sides of it.
    pub(super) fn checkpoint(&mut self) {
        self.checkpoints = self.checkpoints.saturating_add(1);
        let row = (
            format!("cp{}", self.checkpoints),
            self.started.elapsed().as_millis(),
            HidCounters::read(),
        );
        if let Some(prior) = self.last.clone()
            && prior.2 != row.2
        {
            if self.rows.last().is_none_or(|last| last.0 != prior.0) {
                self.push(prior);
            }
            self.push(row.clone());
        }
        self.last = Some(row);
    }

    pub(super) fn summary(&self, rebase: bool) -> String {
        let rows = self
            .rows
            .iter()
            .map(|(phase, at, counters)| {
                format!(
                    "{phase}@{at}:{}/{}/{}",
                    counters.all, counters.null, counters.input
                )
            })
            .collect::<Vec<_>>()
            .join(",");
        format!(
            "rebase={};checkpoints={};dropped={};ms:all/null/input={rows}",
            u8::from(rebase),
            self.checkpoints,
            self.dropped
        )
    }
}

pub(super) fn mark_lease_trace(trace: &Option<Mutex<LeaseCounterTrace>>, phase: &str) {
    if let Some(trace) = trace {
        trace
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .mark(phase);
    }
}

pub(super) fn hid_counter(event_type: u32) -> u32 {
    #[link(name = "CoreGraphics", kind = "framework")]
    unsafe extern "C" {
        fn CGEventSourceCounterForEventType(state: i32, event_type: u32) -> u32;
    }
    // SAFETY: read-only query of the HID-system event counter; it takes no pointers.
    unsafe { CGEventSourceCounterForEventType(1, event_type) }
}

pub(super) fn input_idle_seconds() -> f64 {
    #[link(name = "CoreGraphics", kind = "framework")]
    unsafe extern "C" {
        fn CGEventSourceSecondsSinceLastEventType(state_id: i32, event_type: u32) -> f64;
    }
    // SAFETY: read-only query for the age of any HID-system input event.
    let value = unsafe { CGEventSourceSecondsSinceLastEventType(1, u32::MAX) };
    if value.is_finite() && value >= 0.0 {
        value
    } else {
        0.0
    }
}
