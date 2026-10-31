use std::{
    fs::OpenOptions,
    io::Read,
    os::unix::fs::{FileTypeExt, OpenOptionsExt},
    path::PathBuf,
    time::Duration,
};

use mcu_engine::{EngineRequest, EngineResponse, EngineSocketClient, RequestControl};
use mcu_protocol::TraceContext;
use serde::{Deserialize, Serialize};
use url::Url;

use crate::BrowserError;

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum SiteRuleOrigin {
    Legacy,
    #[default]
    Settings,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SiteRule {
    pub host: String,
    pub port: Option<u16>,
    pub path: String,
    pub subdomains: bool,
    pub www_alias: bool,
    #[serde(default)]
    pub origin: SiteRuleOrigin,
}

fn rule(raw: &str, legacy: bool) -> Result<SiteRule, BrowserError> {
    let raw = raw.trim().to_owned();
    if raw.is_empty()
        || raw.len() > 4096
        || raw.chars().any(char::is_whitespace)
        || raw.contains(['@', '\\', '?', '#'])
    {
        return Err(BrowserError::Policy("browser_policy_invalid"));
    }
    let body = raw.split_once("://").map_or(raw.as_str(), |(_, rest)| rest);
    let wildcard = body.starts_with("*.");
    let parsed = Url::parse(&format!(
        "http://{}",
        body.strip_prefix("*.").unwrap_or(body)
    ))
    .map_err(|_| BrowserError::Policy("browser_policy_invalid"))?;
    let host = parsed
        .host_str()
        .filter(|host| !host.is_empty())
        .ok_or(BrowserError::Policy("browser_policy_invalid"))?
        .trim_end_matches('.')
        .to_owned();
    if host.is_empty() || host.starts_with('.') || host.len() > 253 {
        return Err(BrowserError::Policy("browser_policy_invalid"));
    }
    let authority = body.split('/').next().unwrap_or("");
    let explicit_port = if legacy
        && authority
            .rsplit_once(':')
            .is_some_and(|(_, port)| port.bytes().all(|b| b.is_ascii_digit()))
    {
        Some(
            parsed
                .port_or_known_default()
                .ok_or(BrowserError::Policy("browser_policy_invalid"))?,
        )
    } else {
        None
    };
    if explicit_port == Some(0) {
        return Err(BrowserError::Policy("browser_policy_invalid"));
    }
    Ok(SiteRule {
        host,
        port: explicit_port,
        path: parsed.path().trim_end_matches('/').to_owned(),
        subdomains: legacy || wildcard,
        www_alias: !legacy && !wildcard,
        origin: if legacy {
            SiteRuleOrigin::Legacy
        } else {
            SiteRuleOrigin::Settings
        },
    })
}

fn legacy_rules() -> Result<Vec<SiteRule>, BrowserError> {
    let path = std::env::var_os("MACOS_COMPUTER_USE_SENSITIVE_SITES")
        .map(PathBuf::from)
        .unwrap_or_else(|| {
            PathBuf::from(std::env::var_os("HOME").unwrap_or_default())
                .join("Library/Application Support/macos-computer-use/sensitive-sites.txt")
        });
    let mut file = match OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(path)
    {
        Ok(file) => file,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(_) => return Err(BrowserError::Policy("browser_policy_unavailable")),
    };
    let metadata = file
        .metadata()
        .map_err(|_| BrowserError::Policy("browser_policy_unavailable"))?;
    if !metadata.is_file() || metadata.len() > 1024 * 1024 {
        return Err(BrowserError::Policy("browser_policy_unavailable"));
    }
    let mut text = String::new();
    (&mut file)
        .take(1024 * 1024 + 1)
        .read_to_string(&mut text)
        .map_err(|_| BrowserError::Policy("browser_policy_unavailable"))?;
    if text.len() > 1024 * 1024 {
        return Err(BrowserError::Policy("browser_policy_unavailable"));
    }
    let mut rules = Vec::new();
    let mut count = 0;
    for (index, line) in text.lines().enumerate() {
        let line = line.split('#').next().unwrap_or("").trim();
        if line.is_empty() {
            continue;
        }
        count += 1;
        if count > 5000 {
            return Err(BrowserError::Policy("browser_policy_invalid"));
        }
        // Negative entries only retired old built-ins; they never remove explicit user rules.
        if line.starts_with('-') {
            continue;
        }
        match rule(line, true) {
            Ok(parsed) => rules.push(parsed),
            Err(_) => eprintln!(
                "browser_policy_warning: ignored malformed legacy sensitive-site rule on line {}",
                index + 1
            ),
        }
    }
    Ok(rules)
}

#[derive(Clone)]
pub(crate) struct PolicyAuthority {
    engine: EngineSocketClient,
    socket: PathBuf,
}

impl PolicyAuthority {
    pub fn configured() -> Option<Self> {
        let socket = std::env::var_os("MACOS_COMPUTER_USE_ENGINE_SOCKET")
            .map(PathBuf::from)
            .or_else(|| {
                let path = mcu_engine::default_engine_socket();
                path.symlink_metadata()
                    .ok()
                    .filter(|metadata| metadata.file_type().is_socket())
                    .map(|_| path)
            })?;
        if !socket.is_absolute() {
            return None;
        }
        Some(Self {
            engine: EngineSocketClient::with_limits(
                socket.clone(),
                Duration::from_secs(2),
                mcu_engine::DEFAULT_ENGINE_FRAME_BYTES,
            ),
            socket,
        })
    }

    pub fn identity(&self) -> Option<String> {
        mcu_engine::engine_socket_identity(&self.socket).ok()
    }

    pub async fn authorize(
        &self,
        task: &str,
        browser_pid: u32,
        expected: &str,
    ) -> Result<Vec<SiteRule>, BrowserError> {
        if self.identity().as_deref() != Some(expected) {
            return Err(BrowserError::Policy("browser_policy_changed"));
        }
        let engine = self.engine.clone();
        let task = task.to_owned();
        let rules = tokio::task::spawn_blocking(move || {
            let pid = i32::try_from(browser_pid)
                .map_err(|_| BrowserError::Policy("browser_policy_unavailable"))?;
            let reply = engine.handle_with_id(
                uuid::Uuid::new_v4(),
                EngineRequest::BrowserPolicy { browser_pid: pid },
                TraceContext::root(),
                RequestControl::with_timeout_for_session(Duration::from_secs(2), task),
            );
            let policy = match reply {
                Ok(EngineResponse::BrowserPolicy(policy)) if policy.app.pid == pid => policy,
                Err(error)
                    if matches!(
                        error.code(),
                        "operator_paused"
                            | "app_stopped_by_user"
                            | "consent_denied"
                            | "security_dialog_protected"
                    ) =>
                {
                    return Err(BrowserError::Policy("browser_stopped_by_user"));
                }
                _ => return Err(BrowserError::Policy("browser_policy_unavailable")),
            };
            let mut rules = policy
                .blocked_sites
                .iter()
                .map(|raw| rule(raw, false))
                .collect::<Result<Vec<_>, _>>()?;
            rules.extend(legacy_rules()?);
            if serde_json::to_vec(&rules)
                .map_err(|_| BrowserError::Policy("browser_policy_invalid"))?
                .len()
                > 512 * 1024
            {
                return Err(BrowserError::Policy("browser_policy_invalid"));
            }
            Ok(rules)
        })
        .await
        .map_err(|_| BrowserError::Policy("browser_policy_unavailable"))??;
        if self.identity().as_deref() != Some(expected) {
            return Err(BrowserError::Policy("browser_policy_changed"));
        }
        Ok(rules)
    }
}

pub fn normalize_site(raw: &str) -> Result<String, BrowserError> {
    let value = rule(raw, false)?;
    Ok(format!(
        "{}{}{}",
        if value.subdomains { "*." } else { "" },
        value.host,
        value.path
    ))
}
