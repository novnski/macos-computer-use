//! Transport allowances for retained long-running orchestration. Caller deadlines still win.
use crate::EngineRequest;
use serde_json::Value;
const STEP_ALLOWANCE: u64 = 255_000; // bounded wait/expectation plus native read/dispatch overhead
fn number(value: &Value, key: &str, fallback: u64) -> u64 {
    value.get(key).and_then(Value::as_u64).unwrap_or(fallback)
}
pub fn workflow_request_budget_ms(request: &EngineRequest) -> Option<u64> {
    match request {
        EngineRequest::SavedWorkflow(request) if request.action == "demonstrate" => Some(
            request
                .args
                .get("timeoutMs")
                .and_then(Value::as_u64)
                .unwrap_or(600_000)
                .clamp(1000, 3_600_000)
                .saturating_add(30_000),
        ),
        // Files permit500steps with independent bounded target and expectation waits. Do not
        // silently impose a shorter65-second transport timer on a valid reviewed workflow.
        EngineRequest::SavedWorkflow(request) if request.action == "run" => {
            Some(500 * STEP_ALLOWANCE + 30_000)
        }
        EngineRequest::Teach(request) => Some(request.steps.iter().fold(60_000u64, |sum, step| {
            sum.saturating_add(number(step, "timeoutMs", 600_000).clamp(1000, 3_600_000))
                .saturating_add(
                    step["actions"]
                        .as_array()
                        .map_or(0, |a| a.len() as u64)
                        .saturating_mul(STEP_ALLOWANCE),
                )
        })),
        EngineRequest::NativeBatch(args) => {
            let derived =
                args["steps"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .fold(15_000u64, |sum, step| {
                        sum.saturating_add(match step["type"].as_str() {
                            Some("wait") => number(step, "ms", 0),
                            Some("capture") => 15_000,
                            _ => 8_000u64
                                .saturating_add(
                                    number(step, "durationMs", 0)
                                        .saturating_mul(number(step, "count", 1)),
                                )
                                .saturating_add(number(&step["expect"], "timeoutMs", 0))
                                .saturating_add(number(
                                    step,
                                    "settleMs",
                                    number(args, "settleMs", 1000),
                                )),
                        })
                    });
            Some(
                number(args, "timeoutMs", derived)
                    .clamp(1, 3_600_000)
                    .saturating_add(5000),
            )
        }
        _ => None,
    }
}
