//! Match the direct-client / gateway image contract without sharing session artifacts.
use base64::{Engine as _, engine::general_purpose::STANDARD};
use rmcp::model::{CallToolResult, ContentBlock};
use serde_json::json;
use std::{io::Write, path::PathBuf, sync::atomic::{AtomicU64, Ordering}};

pub struct ResultShape {
    structured: String,
    images: String,
    directory: PathBuf,
    count: AtomicU64,
}

fn choice(name: &str, allowed: &[&str]) -> Result<String, String> {
    let value = std::env::var(name).unwrap_or_default();
    let value = if value.is_empty() { allowed[0].to_owned() } else { value };
    if allowed.contains(&value.as_str()) { Ok(value) } else {
        Err(format!("{name} must be one of {}", allowed.join(", ")))
    }
}

impl ResultShape {
    pub fn from_env() -> Result<Self, String> {
        let base = std::env::var_os("MACOS_COMPUTER_USE_GATEWAY_DIR")
            .map(PathBuf::from).unwrap_or_else(|| std::env::temp_dir().join("macos-computer-use-gateway"));
        Ok(Self {
            structured: choice("MACOS_COMPUTER_USE_STRUCTURED_CONTENT", &["auto", "on", "off"])? ,
            images: choice("MACOS_COMPUTER_USE_IMAGE_OUTPUT", &["auto", "inline", "file"])? ,
            directory: base.join("images").join(uuid::Uuid::new_v4().to_string()),
            count: AtomicU64::new(0),
        })
    }

    pub fn single_form(&self, name: &str) -> bool {
        let outer = name.strip_suffix(" via macos-computer-use-gateway").unwrap_or(name);
        self.structured == "off" || self.structured == "auto" && outer == "codex-mcp-client"
    }

    fn file_images(&self, name: &str) -> bool {
        let outer = name.strip_suffix(" via macos-computer-use-gateway");
        let gateway = name == "macos-computer-use-gateway" || outer.is_some();
        let inline = ["claude-code", "codex-mcp-client"].contains(&outer.unwrap_or("").trim());
        self.images == "file" || self.images == "auto" && gateway && !inline
    }

    fn save(&self, data: &str, mime: &str) -> Result<serde_json::Value, String> {
        let bytes = STANDARD.decode(data).map_err(|_| "invalid base64 image")?;
        if bytes.len() > mcu_js::IMAGE_BYTES_LIMIT { return Err("image exceeds byte budget".into()); }
        let extension = match mime { "image/png" => "png", "image/jpeg" => "jpg", "image/gif" => "gif", _ => return Err("unsupported image type".into()) };
        let mut builder = std::fs::DirBuilder::new();
        builder.recursive(true);
        #[cfg(unix)] {
            use std::os::unix::fs::DirBuilderExt;
            builder.mode(0o700);
        }
        builder.create(&self.directory).map_err(|error| error.to_string())?;
        // UUID owner directories must be real directories, never another session's symlink.
        if !std::fs::symlink_metadata(&self.directory).map_err(|error| error.to_string())?.is_dir() {
            return Err("image owner directory is not a directory".into());
        }
        let path = self.directory.join(format!("image-{}.{}", self.count.fetch_add(1, Ordering::Relaxed), extension));
        let mut options = std::fs::OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)] {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        let mut file = options.open(&path).map_err(|error| error.to_string())?;
        file.write_all(&bytes).map_err(|error| error.to_string())?;
        let mut image = json!({"path":path,"mimeType":mime,"bytes":bytes.len(),"expiresInSeconds":1800});
        if mime == "image/png" && let Ok((width, height)) = mcu_js::png_dimensions(&bytes) {
            image["width"] = json!(width); image["height"] = json!(height);
        }
        Ok(json!({"imageFile": image}))
    }

    pub fn apply(&self, name: &str, mut result: CallToolResult) -> CallToolResult {
        if self.file_images(name) {
            result.content = result.content.into_iter().flat_map(|item| {
                let value = serde_json::to_value(&item).unwrap_or_default();
                if value["type"] != "image" { return vec![item]; }
                match self.save(value["data"].as_str().unwrap_or(""), value["mimeType"].as_str().unwrap_or("")) {
                    Ok(file) => vec![ContentBlock::text(file.to_string())],
                    Err(error) => vec![item, ContentBlock::text(json!({"imageFileError":error}).to_string())],
                }
            }).collect();
        }
        if self.single_form(name) { result.structured_content = None; }
        result
    }
}

impl Drop for ResultShape {
    fn drop(&mut self) { let _ = std::fs::remove_dir_all(&self.directory); }
}
