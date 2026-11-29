use anyhow::{Result, bail};
use mcu_artifacts::{mark_run, output_capacity, policy, run_metadata, session_capacity};
use std::path::Path;
pub(super) fn run(args: &[String]) -> Result<()> {
    match args {
        [a] if a == "policy" => println!("{}", serde_json::to_string(&policy::environment()?)?),
        [a, k] if a == "limit" => println!("{}", policy::limit(k)?),
        [a, p] if a == "mark" => mark_run(Path::new(p))?,
        [a, p] if a == "metadata" => println!("{}", run_metadata(Path::new(p))?),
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
            "usage: mcu-dev artifacts policy | limit NAME | mark PATH | metadata PATH | preflight ROOT | session-preflight ROOT"
        ),
    }
    Ok(())
}
