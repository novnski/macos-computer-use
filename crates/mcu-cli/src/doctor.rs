//! Real native runtime, app-owned readiness and permission diagnostics. No tool grant is inferred.
use super::{Worker, app_path, command, enclosing_app, home, sibling, socket_path};
use crate::{Failure, Result, arguments::Arguments};
use mcu_engine::{EngineRequest, EngineResponse};
use serde_json::{Value, json};
use std::{
    env,
    fs::File,
    io::Read,
    os::unix::fs::PermissionsExt,
    path::{Path, PathBuf},
};

fn native_executable(path: &Path) -> bool {
    let Ok(mut file) = File::open(path) else {
        return false;
    };
    if !file
        .metadata()
        .is_ok_and(|metadata| metadata.is_file() && metadata.permissions().mode() & 0o111 != 0)
    {
        return false;
    }
    let mut magic = [0_u8; 4];
    file.read_exact(&mut magic).is_ok()
        && matches!(
            magic,
            [0xfe, 0xed, 0xfa, 0xce]
                | [0xce, 0xfa, 0xed, 0xfe]
                | [0xfe, 0xed, 0xfa, 0xcf]
                | [0xcf, 0xfa, 0xed, 0xfe]
                | [0xca, 0xfe, 0xba, 0xbe]
                | [0xbe, 0xba, 0xfe, 0xca]
                | [0xca, 0xfe, 0xba, 0xbf]
                | [0xbf, 0xba, 0xfe, 0xca]
        )
}

fn runtime_check() -> Value {
    let executable = env::current_exe().ok();
    let native = executable.as_deref().is_some_and(native_executable);
    let mut products = Vec::new();
    if let Some(parent) = executable.as_deref().and_then(Path::parent) {
        for name in [
            "mcu-server",
            "mcu-gateway",
            "mcu-browser-host",
            "mcu-substitution-guard",
        ] {
            let path = parent.join(name);
            products.push(json!({"path":path,"nativeExecutable":native_executable(&path)}));
        }
        let worker = parent.join(if enclosing_app().is_some() {
            "macos-computer-use-worker"
        } else {
            "mcu-app"
        });
        products.push(json!({"path":worker,"nativeExecutable":native_executable(&worker)}));
    }
    if let Some(bundle) = enclosing_app() {
        let helper = bundle.join("Contents/Helpers/macOS Computer Use Scripts.app/Contents/MacOS/macos-computer-use-scripts");
        products.push(json!({"path":helper,"nativeExecutable":native_executable(&helper)}));
    }
    let complete = native
        && !products.is_empty()
        && products.iter().all(|item| item["nativeExecutable"] == true);
    json!({"status":if complete {"ok"} else {"fail"},"summary":if complete {"Native Rust CLI and runtime executables are present"} else {"Native Rust runtime files are missing or unreadable"},"detail":{"runtime":"rust","executable":executable,"nativeExecutable":native,"format":if native {Some("Mach-O")} else {None},"products":products}})
}

fn installation_check() -> Value {
    let state = crate::installation::state();
    let interrupted = state["pendingRecovery"] == true;
    let dangling = state["cliLink"] == "dangling";
    let summary = if interrupted {
        "An installation was interrupted; run mcu repair"
    } else if dangling {
        "~/.local/bin/mcu points at a missing app; run mcu repair"
    } else if state["installed"] == true {
        "Installed"
    } else {
        "Not installed in ~/Applications"
    };
    json!({"status":if interrupted || dangling {"warn"} else {"info"},"summary":summary,"detail":state})
}

fn unreachable(
    mut checks: serde_json::Map<String, Value>,
    error: Failure,
    launched: Option<bool>,
) -> (Value, u8) {
    checks.insert("worker".into(),json!({"status":"fail","summary":error.message,"detail":{"code":error.code,"launched":launched,"details":error.details}}));
    for id in ["accessibility", "screen_recording", "consent"] {
        checks.insert(id.into(),json!({"status":"skip","summary":"Worker readback unavailable; no permission probe was attempted","detail":{"captureAttempted":false}}));
    }
    (doctor_report(checks, "unreachable", 2), 2)
}

fn grant_check(granted: Option<bool>, passive: bool, simulated: bool, screen: bool) -> Value {
    let label = if screen {
        "Screen Recording"
    } else {
        "Accessibility"
    };
    let summary = format!(
        "{label}: {}{}",
        match granted {
            Some(true) => "allowed",
            Some(false) => "not allowed",
            None => "readback unavailable",
        },
        if simulated {
            " (simulated by the VM-only app provider)"
        } else {
            ""
        }
    );
    let mut detail = json!({"passive":passive,"captureAttempted":false,"simulated":simulated});
    detail[if screen { "stored" } else { "trusted" }] = json!(granted);
    json!({"status":match granted {Some(true)=>"ok",Some(false)=>"fail",None=>"warn"},"summary":summary,"detail":detail})
}

pub(super) fn run(args: &Arguments) -> Result<(Value, u8)> {
    let app = app_path();
    let mut checks = serde_json::Map::new();
    checks.insert("runtime".into(), runtime_check());
    checks.insert("installation".into(), installation_check());
    let present = app.join("Contents/Info.plist").is_file();
    checks.insert("app".into(),json!({"status":if present{"ok"}else{"fail"},"summary":if present{"Worker bundle exists"}else{"Worker bundle missing"},"detail":{"path":app}}));
    let signature = command(
        "/usr/bin/codesign",
        &["--verify", "--deep", "--strict", app.to_str().unwrap_or("")],
    );
    let requirement = command(
        "/usr/bin/codesign",
        &["-d", "-r-", app.to_str().unwrap_or("")],
    );
    let signed = signature.is_ok()
        && requirement
            .as_ref()
            .is_ok_and(|value| !value.contains("cdhash"));
    checks.insert("signature".into(),json!({"status":if signed{"ok"}else{"fail"},"summary":if signed{"Certificate signature verified"}else{"Signature verification failed or ad-hoc"},"detail":{"requirement":requirement.unwrap_or_else(|error|error.message)}}));
    if !present {
        return Ok(unreachable(
            checks,
            Failure::new(
                "worker_missing",
                "Worker bundle is missing; nothing was launched",
                2,
            ),
            Some(false),
        ));
    }
    if !signed || checks["runtime"]["status"] != "ok" {
        return Ok(unreachable(
            checks,
            Failure::new(
                "runtime_unverified",
                "The native runtime/signature could not be verified; nothing was launched",
                2,
            ),
            Some(false),
        ));
    }
    let worker = match Worker::connect(args) {
        Ok(worker) => worker,
        Err(mut error) => {
            if args.flag("no-launch") && error.code == "worker_unreachable" {
                error.code = "worker_not_running".into();
            }
            return Ok(unreachable(
                checks,
                error,
                args.flag("no-launch").then_some(false),
            ));
        }
    };
    let snapshot = match worker.value(EngineRequest::Snapshot, false) {
        Ok(value) => value,
        Err(error) => return Ok(unreachable(checks, error, Some(worker.launched))),
    };
    let permissions = match worker.value(
        EngineRequest::WorkerPermissions {
            recheck_screen_capture: false,
        },
        false,
    ) {
        Ok(value) => value,
        Err(error) => return Ok(unreachable(checks, error, Some(worker.launched))),
    };
    let same_owner = permissions["pid"]
        .as_u64()
        .filter(|pid| *pid > 0 && *pid <= i32::MAX as u64)
        .is_some_and(|pid| worker.owner["pid"].as_u64() == Some(pid));
    if snapshot["runtime"] != "rust" || !same_owner {
        return Ok(unreachable(
            checks,
            Failure::new(
                "worker_identity_unverified",
                "Permission readback did not match the verified Rust app owner",
                2,
            ),
            Some(worker.launched),
        ));
    }
    let simulated = permissions["simulation"] == "missing_grants_vm_only";
    checks.insert(
        "accessibility".into(),
        grant_check(
            permissions["accessibility"].as_bool(),
            args.flag("passive"),
            simulated,
            false,
        ),
    );
    checks.insert(
        "screen_recording".into(),
        grant_check(
            permissions["screenRecording"].as_bool(),
            args.flag("passive"),
            simulated,
            true,
        ),
    );
    if !args.flag("passive") && permissions["accessibility"] == true {
        let probe = worker.request(
            EngineRequest::Observe(
                mcu_engine::ObserveOptions::bounded(
                    mcu_engine::AppTarget::Query {
                        query: "com.apple.dock".into(),
                    },
                    100,
                    8,
                )
                .passive_only(),
            ),
            false,
        );
        checks.insert("accessibility".into(),match probe{
            Ok(EngineResponse::Observe(observation))=>json!({"status":if observation.elements.is_empty(){"warn"}else{"ok"},"summary":"Live Dock accessibility read completed","detail":{"trusted":true,"dockItems":observation.elements.len()}}),
            Err(error)if matches!(error.code.as_str(),"application_not_found"|"app_not_found")=>json!({"status":"warn","summary":"Accessibility allowed; Dock is not running, so a live read was not confirmed","detail":{"trusted":true,"dockItems":0}}),
            Err(error)=>json!({"status":"fail","summary":"Accessibility trust is present but a real AX read failed","detail":{"trusted":true,"code":error.code}}),
            _=>json!({"status":"fail","summary":"Unexpected accessibility probe reply"}),
        });
    }
    if permissions["screenRecording"] == true {
        if args.flag("passive") {
            let usable = permissions["screenCapture"]["lastCapture"] == "succeeded";
            checks.insert("screen_recording".into(),json!({"status":if usable{"ok"}else{"warn"},"summary":if usable{"Allowed; last capture succeeded; live capture skipped"}else{"Allowed in Settings; no successful capture recorded; live capture skipped"},"detail":{"stored":true,"captureAttempted":false,"screenCapture":permissions["screenCapture"]}}));
        } else {
            let probe = worker.value(EngineRequest::CaptureProbe, false);
            checks.insert("screen_recording".into(),match probe{
                Ok(probe)=>json!({"status":if probe["usable"]==true{"ok"}else{"fail"},"summary":if probe["usable"]==true{"Allowed; a 2x2-pixel ScreenCaptureKit probe succeeded"}else{"Allowed in Settings, but the guarded capture probe did not succeed; inspect confirmation evidence"},"detail":{"stored":true,"captureAttempted":probe["captureAttempted"],"screenCapture":probe["confirmation"],"outcome":probe["outcome"],"detail":probe["detail"],"pixelWidth":probe["pixelWidth"],"pixelHeight":probe["pixelHeight"]}}),
                Err(error)=>json!({"status":"fail","summary":"Capture probe unavailable or failed","detail":{"stored":true,"captureAttempted":if error.code=="capture_probe_unavailable"{json!(false)}else{Value::Null},"code":error.code}}),
            });
        }
    }
    checks.insert("worker".into(),json!({"status":"ok","summary":"Rust app owner is reachable and ready","detail":{"socket":socket_path(),"runtime":snapshot["runtime"],"phase":snapshot["phase"],"pid":permissions["pid"],"buildId":worker.owner["buildId"],"instanceId":worker.owner["instanceId"],"sourceBuildId":worker.owner["sourceBuildId"],"ready":worker.owner["ready"],"presentationReady":worker.owner["presentationReady"],"readinessMode":worker.owner["readinessMode"],"launched":worker.launched,"requestedApp":app}}));
    let consent = match worker.value(
        EngineRequest::Consent {
            classify: Vec::new(),
        },
        false,
    ) {
        Ok(status) => {
            json!({"status":"info","summary":format!("Tool approvals belong to the MCP host (settings.enforced {}); user blocklists remain effective",status["settings"]["enforced"]),"detail":{"approvalAuthority":status["approvalAuthority"],"enforced":status["settings"]["enforced"],"settings":status["settings"],"testMode":status["testMode"],"blocklists":status["blocklists"]}})
        }
        Err(error) => {
            json!({"status":"info","summary":"App policy readback unavailable","detail":{"code":error.code}})
        }
    };
    checks.insert("consent".into(), consent);
    let browser_args = Arguments {
        command: "browsers".into(),
        positional: vec![],
        options: Default::default(),
    };
    checks.insert("browsers".into(), match crate::browser::run(&browser_args) {
        Ok(value)=>json!({"status":"info","summary":"Browser registration inventory","detail":value}),
        Err(error)=>json!({"status":"warn","summary":"Browser inventory could not be read","detail":{"code":error.code}}),
    });
    let clients: Vec<_> = [
        "claude",
        "claude-desktop",
        "codex",
        "cursor",
        "gemini",
        "opencode",
        "vscode",
    ]
    .into_iter()
    .filter_map(|client| {
        crate::config::client_path(client)
            .ok()
            .map(|path| json!({"client":client,"present":path.is_file(),"registered":crate::config::client_registered(client),"path":path}))
    })
    .collect();
    checks.insert("clients".into(),json!({"status":"info","summary":"MCP client configuration inventory","detail":{"clients":clients}}));
    let skills: Vec<_> = [
        (
            "claude",
            env::var_os("CLAUDE_CONFIG_DIR")
                .map(PathBuf::from)
                .unwrap_or_else(|| home().join(".claude")),
        ),
        (
            "codex",
            env::var_os("CODEX_HOME")
                .map(PathBuf::from)
                .unwrap_or_else(|| home().join(".codex")),
        ),
    ]
    .into_iter()
    .map(|(target, path)| {
        let path = path.join("skills/macos-computer-use/SKILL.md");
        json!({"target":target,"present":path.is_file(),"path":path})
    })
    .collect();
    checks.insert(
        "skill".into(),
        json!({"status":"info","summary":"Agent skill inventory","detail":{"targets":skills}}),
    );
    // Not read when the worker is unreachable: those early reports stop at the checks above.
    let gateway = env::var_os("MACOS_COMPUTER_USE_GATEWAY_DIR")
        .map(PathBuf::from)
        .unwrap_or_else(|| home().join("Library/Caches/macos-computer-use/gateway-rust"));
    let socket = gateway.join("ipc.sock");
    let gateway_status = if socket.exists() {
        sibling("mcu").and_then(|path|command(path.to_str().unwrap_or(""),&["gateway","--status"])).map(|output|json!({"status":"ok","summary":"Gateway is reachable","detail":{"status":serde_json::from_str::<Value>(&output).ok()}})).unwrap_or_else(|error|json!({"status":"warn","summary":"Gateway status read failed","detail":{"code":error.code}}))
    } else {
        json!({"status":"info","summary":"Gateway is not running","detail":{"directory":gateway}})
    };
    checks.insert("gateway".into(), gateway_status);
    let degraded = checks
        .values()
        .any(|check| check["status"] == "fail" || check["status"] == "warn");
    let exit = if degraded { 1 } else { 0 };
    Ok((
        doctor_report(checks, if degraded { "degraded" } else { "ok" }, exit),
        exit,
    ))
}
fn doctor_report(checks: serde_json::Map<String, Value>, status: &str, exit: u8) -> Value {
    let checks: Vec<_> = checks
        .into_iter()
        .map(|(id, mut check)| {
            check["id"] = json!(id);
            check["title"] = json!(match id.as_str() {
                "app" => "Worker app".to_owned(),
                "runtime" => "Rust runtime".to_owned(),
                "installation" => "Installation".to_owned(),
                "signature" => "Signing identity".to_owned(),
                "worker" => "Worker".to_owned(),
                "accessibility" => "Accessibility".to_owned(),
                "screen_recording" => "Screen Recording".to_owned(),
                "consent" => "App rules".to_owned(),
                "browsers" => "Browsers".to_owned(),
                "clients" => "MCP clients".to_owned(),
                "skill" => "Agent skill".to_owned(),
                "gateway" => "Gateway".to_owned(),
                _ => id.replace('_', " "),
            });
            check
        })
        .collect();
    let checked = command("/bin/date", &["-u", "+%Y-%m-%dT%H:%M:%SZ"]).unwrap_or_default();
    json!({"status":status,"exitCode":exit,"checkedAt":checked.trim(),"version":env!("CARGO_PKG_VERSION"),"checks":checks})
}
