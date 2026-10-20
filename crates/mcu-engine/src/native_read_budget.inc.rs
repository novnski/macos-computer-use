    const AX_READ_STRIKES: u8 = 3;
    const AX_SLOW_ALLOWANCE: Duration = Duration::from_secs(3);

    struct NativeAxReadBudget {
        deadline: Instant,
        per_read: Duration,
        timeouts: u8,
        allowance_used: bool,
        touched: Vec<AXUIElement>,
    }

    impl NativeAxReadBudget {
        fn new(deadline: Instant) -> Self {
            Self {
                deadline,
                per_read: AX_READ_TIMEOUT,
                timeouts: 0,
                allowance_used: false,
                touched: Vec::new(),
            }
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

        fn read<T>(
            &mut self,
            element: &AXUIElement,
            mut operation: impl FnMut() -> Result<T, accessibility::Error>,
        ) -> Option<T> {
            if self.exhausted() {
                return None;
            }
            if self.touched.last().is_none_or(|last| {
                unsafe { CFEqual(last.as_CFTypeRef(), element.as_CFTypeRef()) == 0 }
            }) {
                self.touched.push(element.clone());
            }
            let mut limit = self.read_limit(self.per_read);
            let _ = element.set_messaging_timeout(limit.as_secs_f32());
            let started = Instant::now();
            let mut result = operation();
            let mut elapsed = started.elapsed();
            if is_real_ax_timeout(&result, elapsed, limit) && !self.allowance_used {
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
            result.ok()
        }

        fn read_limit(&self, requested: Duration) -> Duration {
            requested.min(
                self.deadline
                    .saturating_duration_since(Instant::now())
                    .max(Duration::from_millis(250)),
            )
        }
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
