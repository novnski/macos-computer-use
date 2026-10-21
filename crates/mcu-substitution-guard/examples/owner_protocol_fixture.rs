//! VM-only adversarial peer for engine/client E2E. This example never reads or writes
//! preferences, creates a journal, or echoes the request. It is not a shipped product.
use std::io::{BufRead, Read, Write};

const KEYS: [&str; 10] = [
    "NSAutomaticSpellingCorrectionEnabled",
    "NSAutomaticTextReplacementEnabled",
    "NSAutomaticQuoteSubstitutionEnabled",
    "NSAutomaticDashSubstitutionEnabled",
    "NSAutomaticPeriodSubstitutionEnabled",
    "NSAutomaticCapitalizationEnabled",
    "WebAutomaticSpellingCorrectionEnabled",
    "WebAutomaticTextReplacementEnabled",
    "WebAutomaticQuoteSubstitutionEnabled",
    "WebAutomaticDashSubstitutionEnabled",
];

fn ready() -> String {
    format!("{{\"event\":\"ready\",\"suspended\":{KEYS:?},\"alreadyOff\":[]}}\n")
}

fn finished(status: &str) -> String {
    let keys = KEYS
        .iter()
        .map(|key| format!("{key:?}:{status:?}"))
        .collect::<Vec<_>>()
        .join(",");
    format!("{{\"event\":\"finished\",\"reason\":\"closed\",\"restoration\":{{{keys}}}}}\n")
}

fn emit(value: &str) {
    let mut output = std::io::stdout().lock();
    let _ = output.write_all(value.as_bytes());
    let _ = output.flush();
}

fn main() {
    let mut input = std::io::stdin().lock();
    let mut request = String::new();
    if input.by_ref().take(4097).read_line(&mut request).is_err() || request.len() > 4096 {
        std::process::exit(1);
    }
    // Only this unshipped example consumes the fixture selector. The product guard has no
    // fault-injection environment or request fields.
    let scenario = std::env::var("MCU_OWNER_PROTOCOL_FIXTURE").unwrap_or_default();
    match scenario.as_str() {
        "exit_with_final" => emit(&(ready() + &finished("restored"))),
        "setup_refused" => emit("{\"event\":\"error\",\"code\":\"substitution_journal_failed\"}\n"),
        "setup_rollback_unknown" => {
            emit("{\"event\":\"error\",\"code\":\"substitution_restore_unconfirmed\"}\n")
        }
        "defer_ready_until_eof"
        | "defer_ready_until_eof_unknown"
        | "malformed_ready_unknown"
        | "restore_failed"
        | "finish_on_eof" => {
            let deferred = matches!(
                scenario.as_str(),
                "defer_ready_until_eof" | "defer_ready_until_eof_unknown"
            );
            if scenario == "malformed_ready_unknown" {
                emit("{\"event\":\"ready\",\"suspended\":[],\"alreadyOff\":[]}\n");
            } else if !deferred {
                emit(&ready());
            }
            // Block on the actual owner lifetime boundary, never a timing sleep. Discard
            // all bytes so the artifact/protocol cannot disclose any supplied request.
            let mut discarded = [0_u8; 1024];
            loop {
                match input.read(&mut discarded) {
                    Ok(0) | Err(_) => break,
                    Ok(_) => {}
                }
            }
            if deferred {
                emit(
                    &(ready()
                        + &finished(if scenario == "defer_ready_until_eof_unknown" {
                            "restore_failed"
                        } else {
                            "restored"
                        })),
                );
            } else {
                emit(&finished(if scenario == "restore_failed" {
                    "restore_failed"
                } else {
                    "restored"
                }));
            }
        }
        _ => std::process::exit(64),
    }
}
