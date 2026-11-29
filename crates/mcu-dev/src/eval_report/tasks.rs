//! The part of the MacArena task catalogue a round report reads: each task's family, category,
//! instruction and related apps, keyed by task id. Task files are data and are only parsed.
use super::js::{self, Json};
use anyhow::{Context, Result, bail};
use std::{collections::HashMap, fs, path::Path};

pub struct Task {
    pub family: &'static str,
    pub category: String,
    pub instruction: String,
    pub related_apps: Vec<String>,
}

/// Every `.json` file below a directory, in the order JavaScript sorts their paths.
fn json_files(directory: &Path, out: &mut Vec<String>) -> Result<()> {
    if !directory.exists() {
        return Ok(());
    }
    let entries =
        fs::read_dir(directory).with_context(|| format!("list {}", directory.display()))?;
    for entry in entries {
        let entry = entry?;
        let path = entry.path();
        if entry.file_type()?.is_dir() {
            json_files(&path, out)?;
        } else if entry.file_name().to_string_lossy().ends_with(".json") {
            out.push(path.to_string_lossy().into_owned());
        }
    }
    Ok(())
}

/// Loads the catalogue under `base`. A later family replaces an id an earlier one used.
pub fn load(base: &Path) -> Result<HashMap<String, Task>> {
    let mut tasks = HashMap::new();
    for family in ["macarena", "macosworld", "osworld"] {
        let directory = base.join("evaluation_examples").join(family);
        let prefix = format!("{}/", directory.to_string_lossy());
        let mut files = Vec::new();
        json_files(&directory, &mut files)?;
        files.sort_by(|left, right| js::compare_units(left, right));
        for file in files {
            let relative = file.strip_prefix(&prefix).unwrap_or(&file).to_owned();
            let parsed = fs::read(&file)
                .map_err(anyhow::Error::from)
                .and_then(|bytes| js::parse(&String::from_utf8_lossy(&bytes)));
            let Ok(raw) = parsed else {
                tasks.insert(
                    relative,
                    Task {
                        family,
                        category: "unparsed".into(),
                        instruction: String::new(),
                        related_apps: Vec::new(),
                    },
                );
                continue;
            };
            // The frozen loader reads properties of the task and of each listed upload.
            let null_upload = matches!(
                raw.get("pre_upload_files"),
                Some(Json::Array(uploads)) if uploads.contains(&Json::Null)
            );
            if raw == Json::Null || null_upload {
                bail!("task file {file} holds null where an object is read");
            }
            let id = js::present(raw.get("id")).map_or_else(|| relative.clone(), js::string);
            let category = relative.split('/').next().unwrap_or_default().to_owned();
            let related_apps = match raw.get("related_apps") {
                Some(Json::Array(apps)) => apps.iter().map(js::string).collect(),
                _ => Vec::new(),
            };
            tasks.insert(
                id,
                Task {
                    family,
                    category,
                    instruction: js::present(raw.get("instruction"))
                        .map(js::string)
                        .unwrap_or_default(),
                    related_apps,
                },
            );
        }
    }
    Ok(tasks)
}
