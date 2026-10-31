//! Public IOPM leases are changed only by the presentation queue after engine replies.
use core_foundation::{base::TCFType, string::CFString};
use mcu_engine::{ActivityTask, KeepAwakeStatus};
#[link(name = "IOKit", kind = "framework")]
unsafe extern "C" {
    fn IOPMAssertionCreateWithName(
        kind: core_foundation_sys::string::CFStringRef,
        level: u32,
        name: core_foundation_sys::string::CFStringRef,
        id: *mut u32,
    ) -> i32;
    fn IOPMAssertionRelease(id: u32) -> i32;
}
#[derive(Default)]
pub struct Power {
    system: Option<u32>,
    display: Option<u32>,
    system_attempted: bool,
    display_attempted: bool,
    error: Option<String>,
}
impl Power {
    fn create(kind: &str) -> Result<u32, String> {
        let kind = CFString::new(kind);
        let name = CFString::new("macOS Computer Use: computer-use task active");
        let mut id = 0;
        let code = unsafe {
            IOPMAssertionCreateWithName(
                kind.as_concrete_TypeRef(),
                255,
                name.as_concrete_TypeRef(),
                &mut id,
            )
        };
        if code == 0 {
            Ok(id)
        } else {
            Err(format!("IOPM assertion failed (0x{:08x})", code as u32))
        }
    }
    pub fn update(
        &mut self,
        tasks: &[ActivityTask],
        allowed: bool,
        paused: bool,
        background_work: bool,
    ) -> KeepAwakeStatus {
        let limit = if std::env::var("MACOS_COMPUTER_USE_E2E_VM").as_deref() == Ok("1") {
            std::env::var("MACOS_COMPUTER_USE_E2E_KEEP_AWAKE_IDLE_S")
                .ok()
                .and_then(|s| s.parse::<u64>().ok())
                .filter(|s| *s > 0)
                .unwrap_or(900)
        } else {
            900
        };
        let now = mcu_engine::now_ms();
        let active = background_work
            || tasks
                .iter()
                .any(|t| t.in_flight > 0 || now.saturating_sub(t.last_request_ms) < limit * 1000);
        let enabled =
            !paused && std::env::var("MACOS_COMPUTER_USE_ACTIVITY").as_deref() != Ok("off");
        let wanted = active && enabled;
        let display = wanted
            && allowed
            && tasks.iter().any(|t| {
                t.display_requested
                    && (t.in_flight > 0 || now.saturating_sub(t.last_request_ms) < limit * 1000)
            });
        if wanted && !self.system_attempted {
            self.system_attempted = true;
            match Self::create("PreventUserIdleSystemSleep") {
                Ok(id) => {
                    self.system = Some(id);
                    self.error = None;
                }
                Err(e) => self.error = Some(e),
            }
        }
        if display && !self.display_attempted {
            self.display_attempted = true;
            match Self::create("PreventUserIdleDisplaySleep") {
                Ok(id) => self.display = Some(id),
                Err(e) => self.error = Some(e),
            }
        }
        if !display {
            if let Some(id) = self.display.take() {
                unsafe {
                    IOPMAssertionRelease(id);
                }
            }
            self.display_attempted = false;
        }
        if !wanted {
            if let Some(id) = self.system.take() {
                unsafe {
                    IOPMAssertionRelease(id);
                }
            }
            self.system_attempted = false;
        }
        KeepAwakeStatus {
            active: self.system.is_some(),
            display: self.display.is_some(),
            display_allowed: allowed,
            idle_released: !tasks.is_empty() && !active,
            idle_limit_seconds: limit,
            active_tasks: tasks.len(),
            error: self.error.clone(),
        }
    }
}
impl Drop for Power {
    fn drop(&mut self) {
        for id in [self.display.take(), self.system.take()]
            .into_iter()
            .flatten()
        {
            unsafe {
                IOPMAssertionRelease(id);
            }
        }
    }
}
