use anyhow::{Result, bail};
use mcu_artifacts::{mark_run, output_capacity, policy, run_metadata, session_capacity};
use std::path::Path;
#[derive(serde::Serialize)]
struct Verification {
    message: &'static str,
    #[serde(flatten)]
    receipt: mcu_artifacts::Verified,
}
/// What `artifacts guest-api` prints: this driver exports and acknowledges by itself. A rescue
/// compares the line byte for byte before it lets a guest's driver, rather than the tools an
/// older session staged, do either. Drivers from before this command answer with their usage.
pub(super) const GUEST_API: &str = r#"{"version":1,"export":true,"acknowledge":true}"#;

pub(super) fn run(args: &[String]) -> Result<()> {
    match args {
        [a] if a == "policy" => println!("{}", serde_json::to_string(&policy::environment()?)?),
        // Read-only and not tied to the guest: it opens no file and changes nothing.
        [a] if a == "guest-api" => println!("{GUEST_API}"),
        [a, k] if a == "limit" => println!("{}", policy::limit(k)?),
        [a, p] if a == "mark" => mark_run(Path::new(p))?,
        [a, p] if a == "metadata" => println!("{}", run_metadata(Path::new(p))?),
        [a, p] if matches!(a.as_str(), "verify" | "verify-readonly") => {
            let receipt = mcu_artifacts::verify(Path::new(p), a == "verify")?;
            println!(
                "{}",
                serde_json::to_string(&Verification {
                    message: "artifact snapshot verified",
                    receipt
                })?
            );
        }
        [a, s, d] if a == "export" => {
            crate::build_process::install_signals()?;
            let result = mcu_artifacts::export(Path::new(s), Path::new(d), || {
                crate::build_process::cancellation().is_some()
            });
            if result.is_err()
                && let Some(code) = crate::build_process::cancellation()
            {
                std::process::exit(code);
            }
            println!("{}", serde_json::to_string(&result?)?);
        }
        [a, p, d] if a == "restore" => {
            mcu_artifacts::restore(Path::new(p), Path::new(d))?;
            println!("artifact restore complete");
        }
        [a, s, p] if a == "acknowledge" => {
            crate::build_process::install_signals()?;
            let result = mcu_artifacts::acknowledge(Path::new(s), Path::new(p), || {
                crate::build_process::cancellation().is_some()
            });
            if result.is_err()
                && let Some(code) = crate::build_process::cancellation()
            {
                std::process::exit(code);
            }
            result?;
            println!("artifact acknowledgement complete; pending marker cleared and synced");
        }
        [a, p] if a == "preflight" => {
            let c = output_capacity(Path::new(p))?;
            println!(
                r#"{{"message":"artifact capacity available","payloadBytes":{},"metadataBytes":{}}}"#,
                c.payload_bytes, c.metadata_bytes
            );
        }
        [a, p] if a == "session-preflight" => println!(
            r#"{{"message":"artifact capacity available","sessionBytes":{}}}"#,
            session_capacity(Path::new(p))?
        ),
        _ => bail!(
            "usage: mcu-dev artifacts policy | limit NAME | mark PATH | metadata PATH | preflight ROOT | session-preflight ROOT | verify RUN | export SOURCE RUN | restore MANIFEST NEW_DIR | acknowledge SOURCE MANIFEST | guest-api"
        ),
    }
    Ok(())
}
