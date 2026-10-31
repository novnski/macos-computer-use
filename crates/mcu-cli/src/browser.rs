use crate::{
    Failure, Result,
    arguments::Arguments,
    config,
    runtime::{self, home},
};
use base64::Engine;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{env, fs, path::PathBuf};

const HOST: &str = "dev.novnski.macos_computer_use";
const SPECS: &[(&str, &str, &str, &str)] = &[
    (
        "chrome",
        "Google Chrome",
        "com.google.Chrome",
        "Google/Chrome",
    ),
    (
        "chrome-beta",
        "Google Chrome Beta",
        "com.google.Chrome.beta",
        "Google/Chrome Beta",
    ),
    (
        "chrome-dev",
        "Google Chrome Dev",
        "com.google.Chrome.dev",
        "Google/Chrome Dev",
    ),
    (
        "chrome-canary",
        "Google Chrome Canary",
        "com.google.Chrome.canary",
        "Google/Chrome Canary",
    ),
    ("chromium", "Chromium", "org.chromium.Chromium", "Chromium"),
    (
        "edge",
        "Microsoft Edge",
        "com.microsoft.edgemac",
        "Microsoft Edge",
    ),
    (
        "edge-beta",
        "Microsoft Edge Beta",
        "com.microsoft.edgemac.Beta",
        "Microsoft Edge Beta",
    ),
    (
        "edge-dev",
        "Microsoft Edge Dev",
        "com.microsoft.edgemac.Dev",
        "Microsoft Edge Dev",
    ),
    (
        "edge-canary",
        "Microsoft Edge Canary",
        "com.microsoft.edgemac.Canary",
        "Microsoft Edge Canary",
    ),
    (
        "brave",
        "Brave Browser",
        "com.brave.Browser",
        "BraveSoftware/Brave-Browser",
    ),
    (
        "brave-beta",
        "Brave Browser Beta",
        "com.brave.Browser.beta",
        "BraveSoftware/Brave-Browser-Beta",
    ),
    (
        "brave-nightly",
        "Brave Browser Nightly",
        "com.brave.Browser.nightly",
        "BraveSoftware/Brave-Browser-Nightly",
    ),
    ("arc", "Arc", "company.thebrowser.Browser", "Arc/User Data"),
    ("vivaldi", "Vivaldi", "com.vivaldi.Vivaldi", "Vivaldi"),
    (
        "vivaldi-snapshot",
        "Vivaldi Snapshot",
        "com.vivaldi.Vivaldi.snapshot",
        "Vivaldi Snapshot",
    ),
    (
        "opera",
        "Opera",
        "com.operasoftware.Opera",
        "com.operasoftware.Opera",
    ),
    (
        "opera-gx",
        "Opera GX",
        "com.operasoftware.OperaGX",
        "com.operasoftware.OperaGX",
    ),
    ("helium", "Helium", "net.imput.helium", "net.imput.helium"),
];
pub fn run(args: &Arguments) -> Result<Value> {
    let extension = runtime::resources()?.join("extension");
    let manifest: Value = serde_json::from_slice(&fs::read(extension.join("manifest.json"))?)?;
    let key =
        base64::engine::general_purpose::STANDARD
            .decode(manifest["key"].as_str().ok_or_else(|| {
                Failure::new("extension_invalid", "Extension has no public key", 1)
            })?)
            .map_err(|_| {
                Failure::new(
                    "extension_invalid",
                    "Extension public key is invalid base64",
                    1,
                )
            })?;
    let digest = Sha256::digest(key);
    let mut id = String::new();
    for byte in &digest[..16] {
        id.push(char::from(b'a' + (byte >> 4)));
        id.push(char::from(b'a' + (byte & 15)));
    }
    let launcher = if args.command == "install-browser" {
        runtime::durable_executable(runtime::sibling("mcu-browser-host")?)?
    } else {
        runtime::sibling("mcu-browser-host")?
    };
    let dirs: Vec<_> = env::var_os("MACOS_COMPUTER_USE_BROWSER_APP_DIRS")
        .map(|value| env::split_paths(&value).collect())
        .unwrap_or_else(|| vec![PathBuf::from("/Applications"), home().join("Applications")]);
    let choices = args.options.get("browser").cloned().unwrap_or_default();
    if choices
        .iter()
        .any(|id| !SPECS.iter().any(|spec| spec.0 == id))
    {
        return Err(Failure::usage("Unknown browser ID"));
    }
    let mut rows = Vec::new();
    let mut registered = Vec::new();
    let mut foreign_found = false;
    for &(browser, name, bundle, data) in SPECS {
        let installed = dirs
            .iter()
            .flat_map(|directory| {
                fs::read_dir(directory)
                    .into_iter()
                    .flatten()
                    .filter_map(|entry| entry.ok())
                    .map(|entry| entry.path())
            })
            .find(|path| {
                path.extension().is_some_and(|ext| ext == "app")
                    && runtime::plist(path, "CFBundleIdentifier").is_ok_and(|id| id == bundle)
            });
        let path = home()
            .join("Library/Application Support")
            .join(data)
            .join(format!("NativeMessagingHosts/{HOST}.json"));
        let old = match fs::read(&path) {
            Ok(bytes) => Some(bytes),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => None,
            Err(error) => return Err(error.into()),
        };
        let previous = old
            .as_ref()
            .and_then(|bytes| serde_json::from_slice::<Value>(bytes).ok());
        let wanted = json!({"name":HOST,"description":"macOS Computer Use MCP","path":launcher,"type":"stdio","allowed_origins":[format!("chrome-extension://{id}/")]});
        let owned = previous
            .as_ref()
            .is_some_and(|value| value["path"] == json!(launcher) && value["name"] == HOST);
        let same = previous.as_ref() == Some(&wanted);
        let selected = args.command == "install-browser"
            && if !choices.is_empty() {
                choices.iter().any(|id| id == browser)
            } else {
                installed.is_some() || args.flag("all")
            };
        let mut action = if same { "unchanged" } else { "not_registered" };
        let mut backup = None;
        if selected {
            if old.is_some() && !owned && !args.flag("replace") {
                foreign_found = true;
                action = "foreign_host";
            } else {
                action = if same {
                    "unchanged"
                } else if old.is_some() {
                    "update"
                } else {
                    "create"
                };
                if !same {
                    backup = config::write_config(
                        &path,
                        old.as_deref(),
                        format!("{}\n", serde_json::to_string_pretty(&wanted)?).as_bytes(),
                        args.flag("dry-run"),
                    )?;
                }
            }
        }
        let will_own =
            owned || (selected && action != "foreign_host" && (!args.flag("dry-run") || same));
        let url = if browser.starts_with("edge") {
            "edge://extensions"
        } else if browser.starts_with("brave") {
            "brave://extensions"
        } else if browser == "arc" {
            "arc://extensions"
        } else if browser.starts_with("vivaldi") {
            "vivaldi://extensions"
        } else if browser.starts_with("opera") {
            "opera://extensions"
        } else {
            "chrome://extensions"
        };
        let row = json!({"id":browser,"name":name,"bundleId":bundle,"installed":installed.is_some(),"app":installed,"registered":same||(selected&&action!="foreign_host"&&!args.flag("dry-run")),"ownedByThisCopy":will_own,"manifest":path,"extensionsUrl":url,"action":action,"backup":backup});
        if will_own {
            registered.push(json!({"id":browser,"name":name,"bundleId":bundle,"manifest":path,"extensionsUrl":url}));
        }
        rows.push(row);
    }
    if args.command == "install-browser" && !args.flag("dry-run") {
        let setup = home().join("Library/Application Support/macOS Computer Use MCP");
        let primary = registered
            .iter()
            .find(|row| row["id"] == "chrome")
            .or(registered.first())
            .and_then(|row| row["manifest"].as_str())
            .unwrap_or("");
        for (file, data) in [
            (
                "browser-setup.json",
                json!({"extensionId":id,"extensionPath":extension,"nativeHost":primary}),
            ),
            (
                "native-hosts.json",
                json!({"version":1,"extensionId":id,"extensionPath":extension,"launcher":launcher,"browsers":registered}),
            ),
        ] {
            let path = setup.join(file);
            let old = fs::read(&path).ok();
            config::write_config(
                &path,
                old.as_deref(),
                format!("{}\n", serde_json::to_string_pretty(&data)?).as_bytes(),
                false,
            )?;
        }
    }
    Ok(
        json!({"ok":!foreign_found,"extensionId":id,"extensionPath":extension,"launcher":launcher,"launcherAction":"native_binary","browsers":rows,"results":rows}),
    )
}
