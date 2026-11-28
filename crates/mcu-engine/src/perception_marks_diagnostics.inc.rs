// Temporary, explicit private-VM fixture diagnostics. Remove after the marks investigation.
const MARK_DIAGNOSTIC_ROWS: usize = 1024;
const MARK_DIAGNOSTIC_BYTES: usize = 256 * 1024;
static MARK_DIAGNOSTIC_SEEN: std::sync::atomic::AtomicU8 = std::sync::atomic::AtomicU8::new(0);

struct MarkDiagnostics {
    directory: std::path::PathBuf,
    source_sha256: String,
}

impl MarkDiagnostics {
    fn start(capture: &ScreenCapture, annotate: bool) -> Option<Arc<Self>> {
        use std::os::unix::fs::{DirBuilderExt, MetadataExt};
        if !annotate
            || std::env::var("MACOS_COMPUTER_USE_MARKS_DIAGNOSTICS").as_deref() != Ok("1")
            || !crate::private_engine::private_vm_diagnostics()
        {
            return None;
        }
        let (fixture, flag) = match capture.app.bundle_id.as_deref()? {
            "dev.novnski.macos-computer-use.fixture.marks" => ("board", 1),
            "dev.novnski.macos-computer-use.fixture.electron" => ("electron", 2),
            _ => return None,
        };
        let root = std::path::PathBuf::from(std::env::var_os(
            "MACOS_COMPUTER_USE_MARKS_DIAGNOSTICS_DIR",
        )?);
        let metadata = std::fs::symlink_metadata(&root).ok()?;
        if !root.is_absolute()
            || !metadata.is_dir()
            || metadata.uid() != unsafe { libc::geteuid() }
            || metadata.mode() & 0o777 != 0o700
            || std::fs::canonicalize(&root).ok()? != root
            || capture.png.len() > 16 * 1024 * 1024
            || MARK_DIAGNOSTIC_SEEN.fetch_or(flag, Ordering::AcqRel) & flag != 0
        {
            return None;
        }
        let directory = root.join(format!("{fixture}-{}", uuid::Uuid::new_v4()));
        std::fs::DirBuilder::new()
            .mode(0o700)
            .create(&directory)
            .ok()?;
        use sha2::Digest;
        let source_sha256 = format!("{:x}", sha2::Sha256::digest(&capture.png));
        let diagnostic = Arc::new(Self {
            directory,
            source_sha256,
        });
        diagnostic.write("masked.png", &capture.png).ok()?;
        diagnostic.write_json(
            "source",
            &serde_json::json!({
                "sourceSha256": diagnostic.source_sha256,
                "sourceBytes": capture.png.len(),
                "windowId": capture.window_id,
                "frame": capture.frame,
                "pixelWidth": capture.pixel_width,
                "pixelHeight": capture.pixel_height,
                "redactedRegions": capture.redacted_regions,
                "sourceTime": capture.source_time.as_ref().map(|(_, time)| time),
                "fixture": fixture,
            }),
        );
        Some(diagnostic)
    }

    fn write(&self, name: &str, bytes: &[u8]) -> std::io::Result<()> {
        use std::{io::Write, os::unix::fs::OpenOptionsExt};
        let mut file = std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o600)
            .custom_flags(libc::O_NOFOLLOW)
            .open(self.directory.join(name))?;
        file.write_all(bytes)
    }

    fn write_json(&self, stage: &str, value: &serde_json::Value) {
        if let Ok(bytes) = serde_json::to_vec(value)
            && bytes.len() <= MARK_DIAGNOSTIC_BYTES + 4096
            && self.write(&format!("{stage}.json"), &bytes).is_ok()
        {
            return;
        }
        eprintln!("Private marks diagnostic stage could not be retained: {stage}");
    }

    fn rows(&self, stage: &str, total: usize, values: impl IntoIterator<Item = serde_json::Value>) {
        let mut rows = Vec::new();
        let mut bytes = 0;
        for value in values.into_iter().take(MARK_DIAGNOSTIC_ROWS) {
            let size = serde_json::to_vec(&value).map_or(MARK_DIAGNOSTIC_BYTES, |row| row.len());
            if bytes + size > MARK_DIAGNOSTIC_BYTES {
                break;
            }
            bytes += size;
            rows.push(value);
        }
        self.write_json(
            stage,
            &serde_json::json!({
                "sourceSha256": self.source_sha256,
                "totalRows": total,
                "retainedRows": rows.len(),
                "truncated": rows.len() < total,
                "items": rows,
            }),
        );
    }

    fn marks(&self, stage: &str, values: &[VisualMark]) {
        self.rows(
            stage,
            values.len(),
            values.iter().map(|mark| {
                serde_json::json!({
                    "bounds": mark.bounds, "source": mark.source, "sources": mark.sources,
                    "kind": mark.kind, "confidence": mark.confidence,
                    "label": mark.label.chars().take(160).collect::<String>(),
                })
            }),
        );
    }
}
