mod arguments;
mod browser;
mod config;
mod config_json;
mod diagnostics;
mod direct;
mod installation;
mod output;
mod package_inventory;
mod readiness;
mod runtime;
mod waits;

use arguments::Arguments;
use serde_json::{Value, json};
use std::{
    os::unix::process::CommandExt,
    process::{Command, ExitCode},
};

#[derive(Debug)]
pub struct Failure {
    pub code: String,
    pub message: String,
    pub exit: u8,
    pub details: Option<Box<Value>>,
}
pub type Result<T> = std::result::Result<T, Failure>;
impl Failure {
    pub fn new(code: &str, message: impl ToString, exit: u8) -> Self {
        Self {
            code: code.into(),
            message: message.to_string(),
            exit,
            details: None,
        }
    }
    pub fn usage(message: impl ToString) -> Self {
        Self::new("usage_error", message, 64)
    }
}
impl From<std::io::Error> for Failure {
    fn from(value: std::io::Error) -> Self {
        Self::new("io_error", value, 1)
    }
}
impl From<serde_json::Error> for Failure {
    fn from(value: serde_json::Error) -> Self {
        Self::new("invalid_json", value, 1)
    }
}

fn run(args: &Arguments) -> Result<(Value, u8)> {
    if args.command == "help" || args.flag("help") {
        println!(
            "mcu — macOS Computer Use\n\npermissions, apps, observe, screenshot, click, type, set, key, scroll, wait, menu, layout\ndoctor [--passive] [--no-launch]\ndiagnostics [--out NEW_FILE] [--trace FILE ...]\ninstall-client <claude|claude-desktop|codex|cursor|gemini|opencode|vscode> [--gateway] [--dry-run] [--force]\ninstall-skill [claude|codex|all] [--dry-run] [--force]\ninstall-browser [--browser ID ...|--all] [--replace] [--dry-run]\ninstall [SOURCE.app] [--destination PATH] [--restart]\nrepair [SOURCE.app] [--destination PATH] [--restart]\nrollback [--destination PATH] [--restart]\nuninstall [--destination PATH]\nstop [--expected-instance UUID]\nsetup, status, restart, browsers, version, mcp, gateway [--status|--stop]\nworker-stdio, worker-daemon SOCKET\n\nEvery command accepts --json and --no-launch. Select one target with --role/--title/--label/--description/--value [--exact] [--nth N].\nExit: 0 success, 1 error, 2 unreachable, 3 outcome unknown (observe; never replay), 64 usage."
        );
        return Ok((Value::Null, 0));
    }
    match args.command.as_str() {
        "mcp" | "gateway" | "worker-stdio" | "worker-daemon" => {
            let binary = if args.command == "gateway" {
                "mcu-gateway"
            } else {
                "mcu-server"
            };
            if !args.flag("status") && !args.flag("stop") {
                runtime::Worker::ensure_ready(args)?;
            }
            let mut command = Command::new(runtime::sibling(binary)?);
            command.env("MACOS_COMPUTER_USE_ENGINE_SOCKET", runtime::socket_path());
            // The server refuses to start without this; clients only ever run `mcu mcp`.
            command.env("MACOS_COMPUTER_USE_RUST_CONNECTED_SERVER", "1");
            command.env("MACOS_COMPUTER_USE_GATEWAY_RUNTIME", "rust");
            command.env(
                "MACOS_COMPUTER_USE_RUST_SERVER",
                runtime::sibling("mcu-server")?,
            );
            if args.command == "worker-stdio" {
                command.arg("--worker-stdio");
            }
            if args.command == "worker-daemon" {
                command.args(["--daemon", args.positional[0].as_str()]);
            }
            if args.flag("status") {
                command.arg("--status");
            }
            if args.flag("stop") {
                command.arg("--stop");
            }
            let error = command.exec();
            Err(Failure::new("runtime_failed", error, 1))
        }
        "install-client" => config::client(args).map(|value| (value, 0)),
        "install-skill" => config::skill(args).map(|value| (value, 0)),
        "browsers" | "install-browser" => browser::run(args).map(|value| {
            let exit = if value["ok"] == false { 1 } else { 0 };
            (value, exit)
        }),
        "install" | "repair" | "rollback" | "uninstall" | "restart" | "stop" => {
            installation::run(args).map(|value| (value, 0))
        }
        "doctor" => runtime::doctor(args),
        "diagnostics" => diagnostics::run(args).map(|value| (value, 0)),
        "status" => Ok((
            readiness::control(
                &runtime::socket_path(),
                json!({"method":"lifecycle","action":"status"}),
                std::time::Duration::from_secs(2),
            )?,
            0,
        )),
        "setup" => {
            let worker = runtime::Worker::connect(args)?;
            let request =
                serde_json::from_value(json!({"method":"request_permissions"})).map_err(|_| {
                    Failure::new(
                        "setup_unavailable",
                        "Worker does not implement the native setup request",
                        1,
                    )
                })?;
            Ok((worker.value(request, false)?, 0))
        }
        "version" => Ok((
            json!({"version":env!("CARGO_PKG_VERSION"),"runtime":"rust","layout":if runtime::enclosing_app().is_some(){"bundle"}else{"standalone"},"root":runtime::enclosing_app(),"executable":std::env::current_exe()?,"app":runtime::app_path(),"buildId":runtime::bundle_build_id(&runtime::app_path()).ok(),"sourceBuildId":runtime::plist(&runtime::app_path(),"MacOSComputerUseBuildID").ok(),"appBuildId":runtime::plist(&runtime::app_path(),"MacOSComputerUseBuildID").ok(),"socket":runtime::socket_path()}),
            0,
        )),
        _ => direct::run(args).map(|value| (value, 0)),
    }
}

fn main() -> ExitCode {
    let raw: Vec<String> = std::env::args().skip(1).collect();
    let json_output = raw.iter().any(|value| value == "--json");
    let result = Arguments::parse(raw).and_then(|args| {
        let (value, exit) = run(&args)?;
        let human = (!json_output).then(|| output::format(&args, &value));
        Ok((value, exit, human))
    });
    match result {
        Ok((value, exit, human)) => {
            if !value.is_null() {
                if json_output {
                    println!("{}", json!({"ok":exit == 0,"data":value}));
                } else {
                    println!("{}", human.unwrap_or_default());
                }
            }
            ExitCode::from(exit)
        }
        Err(error) => {
            if json_output {
                println!(
                    "{}",
                    json!({"ok":false,"error":{"code":error.code,"message":error.message,"details":error.details}})
                );
            } else {
                eprintln!("mcu: {}: {}", error.code, error.message);
            }
            ExitCode::from(error.exit)
        }
    }
}
