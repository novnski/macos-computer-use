    const AX_READ_STRIKES: u8 = 3;
    const AX_SLOW_ALLOWANCE: Duration = Duration::from_secs(3);

    struct NativeAxReadBudget {
        deadline: Instant,
        strict: bool,
        per_read: Duration,
        timeouts: u8,
        allowance_used: bool,
        structural_incomplete: bool,
        structural_reads: u16,
        first_structural_failure: Option<(u16, i32)>,
        touched: Vec<AXUIElement>,
    }

    impl NativeAxReadBudget {
        fn new(deadline: Instant) -> Self {
            Self {
                deadline,
                strict: false,
                per_read: AX_READ_TIMEOUT,
                timeouts: 0,
                allowance_used: false,
                structural_incomplete: false,
                structural_reads: 0,
                first_structural_failure: None,
                touched: Vec::new(),
            }
        }

        fn successor(deadline: Instant) -> Self {
            let mut budget = Self::new(deadline);
            budget.strict = true;
            budget
        }

        fn exhausted(&self) -> bool {
            self.timeouts >= AX_READ_STRIKES || Instant::now() >= self.deadline
        }

        fn timed_out(&self) -> u8 {
            self.timeouts
        }

        fn stopped(&self) -> bool {
            self.timeouts >= AX_READ_STRIKES
        }

        fn structurally_complete(&self) -> bool {
            !self.structural_incomplete && self.timeouts == 0 && Instant::now() < self.deadline
        }

        fn read<T>(
            &mut self,
            element: &AXUIElement,
            operation: impl FnMut() -> Result<T, accessibility::Error>,
        ) -> Option<T> {
            self.read_result(element, operation)?.ok()
        }

        fn read_structural<T>(
            &mut self,
            element: &AXUIElement,
            allow_absent: bool,
            operation: impl FnMut() -> Result<T, accessibility::Error>,
        ) -> Option<T> {
            let result = self.read_result(element, operation);
            self.structural_reads = self.structural_reads.saturating_add(1);
            if result.as_ref().is_none_or(|result| {
                result.as_ref().err().is_some_and(|error| {
                    !allow_absent || !is_absent_ax_attribute(error)
                })
            }) {
                self.structural_incomplete = true;
                let code = match &result {
                    Some(Err(accessibility::Error::Ax(code))) => *code,
                    _ => 0,
                };
                self.first_structural_failure
                    .get_or_insert((self.structural_reads, code));
            }
            result?.ok()
        }

        fn read_result<T>(
            &mut self,
            element: &AXUIElement,
            mut operation: impl FnMut() -> Result<T, accessibility::Error>,
        ) -> Option<Result<T, accessibility::Error>> {
            if self.exhausted() {
                return None;
            }
            if self.touched.last().is_none_or(|last| {
                unsafe { CFEqual(last.as_CFTypeRef(), element.as_CFTypeRef()) == 0 }
            }) {
                self.touched.push(element.clone());
            }
            let mut limit = self.read_limit(self.per_read);
            if self.strict && limit.is_zero() {
                return None;
            }
            if element.set_messaging_timeout(limit.as_secs_f32()).is_err() && self.strict {
                self.structural_incomplete = true;
                return None;
            }
            let started = Instant::now();
            let mut result = operation();
            let mut elapsed = started.elapsed();
            if !self.strict && is_real_ax_timeout(&result, elapsed, limit) && !self.allowance_used {
                self.allowance_used = true;
                limit = self.read_limit(AX_SLOW_ALLOWANCE);
                let _ = element.set_messaging_timeout(limit.as_secs_f32());
                let retried = Instant::now();
                result = operation();
                elapsed = retried.elapsed();
                if !is_ax_cannot_complete(&result) {
                    self.per_read = self.per_read.max(limit);
                }
            }
            if is_real_ax_timeout(&result, elapsed, limit) {
                self.timeouts = self.timeouts.saturating_add(1);
            }
            Some(result)
        }

        fn read_limit(&self, requested: Duration) -> Duration {
            let remaining = self.deadline.saturating_duration_since(Instant::now());
            requested.min(if self.strict {
                remaining
            } else {
                remaining.max(Duration::from_millis(250))
            })
        }
    }

    fn is_absent_ax_attribute(error: &accessibility::Error) -> bool {
        matches!(error, accessibility::Error::Ax(code) if *code == kAXErrorNoValue || *code == kAXErrorAttributeUnsupported)
    }

    impl Drop for NativeAxReadBudget {
        fn drop(&mut self) {
            for element in &self.touched {
                let _ = element.set_messaging_timeout(0.0);
            }
        }
    }

    fn is_real_ax_timeout<T>(
        result: &Result<T, accessibility::Error>,
        elapsed: Duration,
        limit: Duration,
    ) -> bool {
        is_ax_cannot_complete(result)
            && elapsed.as_secs_f64() >= limit.as_secs_f64() * 0.8
    }

    fn is_ax_cannot_complete<T>(result: &Result<T, accessibility::Error>) -> bool {
        matches!(result, Err(accessibility::Error::Ax(code)) if *code == kAXErrorCannotComplete)
    }
