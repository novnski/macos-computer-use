/// Counts only. They show whether one slow read or a late quiet wait used up the settle budget.
#[derive(Default)]
struct SuccessorReadTiming {
    reads: u64,
    first_ms: u64,
    slowest_ms: u64,
    last_ms: u64,
    quiet_overshoot_ms: u64,
    fastest_ms: u64,
    confirm_read: bool,
}

impl SuccessorReadTiming {
    fn note_read(&mut self, elapsed: Duration) {
        let elapsed = elapsed.as_millis().min(u128::from(u64::MAX)) as u64;
        if self.reads == 0 {
            self.first_ms = elapsed;
            self.fastest_ms = elapsed;
        }
        self.fastest_ms = self.fastest_ms.min(elapsed);
        self.reads += 1;
        self.slowest_ms = self.slowest_ms.max(elapsed);
        self.last_ms = elapsed;
    }

    fn note_quiet(&mut self, requested: Duration, elapsed: Duration) {
        let overshoot = elapsed.saturating_sub(requested).as_millis();
        self.quiet_overshoot_ms += overshoot.min(u128::from(u64::MAX)) as u64;
    }

    /// One slow read can use up the usual headroom while a pending candidate's confirmation still
    /// fits, and sleeping out that time could never settle it. Allowed once per paired read, under
    /// the same rule and deadline. This paired read's fastest read is the estimate, floor 40 ms.
    fn take_confirmation(&mut self, candidate: bool, remaining: Duration, quiet: Duration) -> bool {
        let fits = remaining > quiet + Duration::from_millis(self.fastest_ms.max(40));
        let allowed = candidate && !self.confirm_read && fits;
        self.confirm_read |= allowed;
        allowed
    }

    fn emit(&self, telemetry: &Telemetry, settled: bool, candidate: bool, started: Instant) {
        telemetry
            .event(mcu_telemetry::Level::Debug, "successor_reads", None)
            .flag("settled", settled)
            .flag("candidateActive", candidate)
            .flag("confirmRead", self.confirm_read)
            .count("reads", self.reads)
            .count("firstReadMs", self.first_ms)
            .count("slowestReadMs", self.slowest_ms)
            .count("lastReadMs", self.last_ms)
            .count("quietOvershootMs", self.quiet_overshoot_ms)
            .count("elapsedMs", started.elapsed().as_millis().min(u128::from(u64::MAX)) as u64)
            .emit();
    }
}
