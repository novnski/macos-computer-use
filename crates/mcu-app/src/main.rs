use std::{
    path::PathBuf,
    process::ExitCode,
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};

use gpui::{
    App, Application, Bounds, Context, Render, Window, WindowBounds, WindowOptions, div,
    prelude::*, px, rgb, size,
};
use mcu_engine::{
    DEFAULT_ENGINE_FRAME_BYTES, EngineSnapshot, EngineSocketHost, LocalEngine, OperatorCommand,
};
use mcu_protocol::TraceContext;
use mcu_telemetry::{Level, Telemetry, TelemetryConfig};

struct StatusView {
    snapshot: EngineSnapshot,
}

impl Render for StatusView {
    fn render(&mut self, _window: &mut Window, _cx: &mut Context<Self>) -> impl IntoElement {
        let permissions = self.snapshot.permissions;
        let frontmost = self
            .snapshot
            .applications
            .frontmost
            .as_ref()
            .map(|app| format!("{} · pid {}", app.name, app.pid))
            .unwrap_or_else(|| "No regular frontmost app".to_string());
        div()
            .size_full()
            .flex()
            .flex_col()
            .gap_5()
            .p_8()
            .bg(rgb(0x101318))
            .text_color(rgb(0xf3f5f7))
            .child(
                div()
                    .text_2xl()
                    .font_weight(gpui::FontWeight::SEMIBOLD)
                    .child("macOS Computer Use · Rust preview"),
            )
            .child(div().text_sm().text_color(rgb(0x99a2ad)).child(format!(
                "{} · {} · {}",
                self.snapshot.platform.os_version,
                self.snapshot.platform.architecture,
                self.snapshot.phase
            )))
            .child(
                div()
                    .flex()
                    .gap_4()
                    .child(status_card("Accessibility", permissions.accessibility))
                    .child(status_card(
                        "Screen Recording",
                        permissions.screen_recording,
                    )),
            )
            .child(
                div()
                    .flex()
                    .flex_col()
                    .gap_2()
                    .p_5()
                    .rounded_lg()
                    .border_1()
                    .border_color(rgb(0x2b323c))
                    .bg(rgb(0x171b21))
                    .child(
                        div()
                            .text_sm()
                            .text_color(rgb(0x99a2ad))
                            .child("Frontmost application"),
                    )
                    .child(div().text_lg().child(frontmost))
                    .child(div().text_sm().text_color(rgb(0x99a2ad)).child(format!(
                        "{} regular/accessory applications discovered without activation",
                        self.snapshot.applications.running.len()
                    ))),
            )
            .child(
                div()
                    .text_sm()
                    .text_color(rgb(0x77c9a5))
                    .child("Passive read path · no permission prompt · no input dispatch"),
            )
    }
}

fn status_card(label: &'static str, allowed: bool) -> impl IntoElement {
    let (state, color) = if allowed {
        ("Allowed", rgb(0x77c9a5))
    } else {
        ("Not allowed", rgb(0xe2ad65))
    };
    div()
        .flex_1()
        .flex()
        .flex_col()
        .gap_2()
        .p_5()
        .rounded_lg()
        .border_1()
        .border_color(rgb(0x2b323c))
        .bg(rgb(0x171b21))
        .child(div().text_sm().text_color(rgb(0x99a2ad)).child(label))
        .child(div().text_lg().text_color(color).child(state))
}

fn main() -> ExitCode {
    let telemetry = match TelemetryConfig::new("mcu-app").and_then(Telemetry::start) {
        Ok(value) => value,
        Err(error) => {
            eprintln!("mcu-app telemetry setup failed: {error}");
            return ExitCode::from(70);
        }
    };
    let mut process = telemetry.process_guard();
    let engine = LocalEngine::new(telemetry.clone());
    if std::env::args().any(|argument| argument == "--engine-host") {
        if std::env::var("MACOS_COMPUTER_USE_RUST_APP_PREVIEW").as_deref() != Ok("1") {
            eprintln!(
                "mcu-app engine host is migration-only; set the Rust preview guard in VM E2E"
            );
            return ExitCode::from(78);
        }
        let Some(socket_path) =
            std::env::var_os("MACOS_COMPUTER_USE_ENGINE_SOCKET").map(PathBuf::from)
        else {
            eprintln!("mcu-app engine host requires MACOS_COMPUTER_USE_ENGINE_SOCKET");
            return ExitCode::from(64);
        };
        let host = match EngineSocketHost::start(&socket_path, engine.clone(), engine_frame_limit())
        {
            Ok(value) => value,
            Err(error) => {
                eprintln!("mcu-app engine host failed: {error}");
                return ExitCode::from(70);
            }
        };
        telemetry
            .event(Level::Info, "engine_host_start", None)
            .emit();
        let ready_file = std::env::var_os("MACOS_COMPUTER_USE_READY_FILE").map(PathBuf::from);
        if let Some(path) = ready_file {
            let _ = std::fs::write(path, format!("{}\n", host.path().display()));
        }
        let stop_file = std::env::var_os("MACOS_COMPUTER_USE_STOP_FILE").map(PathBuf::from);
        let operator_file =
            std::env::var_os("MACOS_COMPUTER_USE_OPERATOR_CONTROL_FILE").map(PathBuf::from);
        let exit_after = std::env::var("MACOS_COMPUTER_USE_EXIT_AFTER_MS")
            .ok()
            .and_then(|value| value.parse::<u64>().ok())
            .map(Duration::from_millis);
        let started = Instant::now();
        loop {
            if stop_file.as_ref().is_some_and(|path| path.exists())
                || exit_after.is_some_and(|duration| started.elapsed() >= duration)
            {
                break;
            }
            if let Some(path) = operator_file.as_ref()
                && let Ok(source) = std::fs::read_to_string(path)
                && let Ok(command) = serde_json::from_str::<OperatorCommand>(&source)
            {
                // Remove before applying: a crash may lose a command but can never replay it.
                if std::fs::remove_file(path).is_ok() {
                    engine.apply_operator_command(command);
                }
            }
            std::thread::sleep(Duration::from_millis(20));
        }
        drop(host);
        telemetry
            .event(Level::Info, "engine_host_stop", None)
            .emit();
        let _ = telemetry.shutdown(Duration::from_secs(1));
        process.mark_clean();
        return ExitCode::SUCCESS;
    }
    let snapshot = match engine.snapshot(TraceContext::root().with_benchmark_env()) {
        Ok(value) => value,
        Err(error) => {
            eprintln!("mcu-app native snapshot failed: {error}");
            return ExitCode::from(70);
        }
    };
    if std::env::args().any(|argument| argument == "--probe-json") {
        match serde_json::to_string(&snapshot) {
            Ok(value) => println!("{value}"),
            Err(error) => {
                eprintln!("mcu-app probe serialization failed: {error}");
                return ExitCode::from(70);
            }
        }
        let _ = telemetry.shutdown(Duration::from_secs(1));
        process.mark_clean();
        return ExitCode::SUCCESS;
    }
    if std::env::var("MACOS_COMPUTER_USE_RUST_APP_PREVIEW").as_deref() != Ok("1") {
        eprintln!(
            "mcu-app is a migration preview, not the production worker; use --probe-json or the VM Rust app E2E"
        );
        return ExitCode::from(78);
    }
    let engine_host = match std::env::var_os("MACOS_COMPUTER_USE_ENGINE_SOCKET") {
        Some(path) => {
            match EngineSocketHost::start(PathBuf::from(path), engine.clone(), engine_frame_limit())
            {
                Ok(value) => {
                    telemetry
                        .event(Level::Info, "engine_host_start", None)
                        .emit();
                    Some(value)
                }
                Err(error) => {
                    eprintln!("mcu-app headed engine host failed: {error}");
                    return ExitCode::from(70);
                }
            }
        }
        None => None,
    };

    let engine_host = Arc::new(Mutex::new(engine_host));
    telemetry.event(Level::Info, "gpui_start", None).emit();
    let _ = telemetry.flush(Duration::from_secs(1));
    let ready_file = std::env::var_os("MACOS_COMPUTER_USE_READY_FILE").map(PathBuf::from);
    let exit_after = std::env::var("MACOS_COMPUTER_USE_EXIT_AFTER_MS")
        .ok()
        .and_then(|value| value.parse::<u64>().ok())
        .filter(|value| *value > 0);
    let app_telemetry = telemetry.clone();
    let app_engine_host = engine_host.clone();
    Application::new().run(move |cx: &mut App| {
        let quit_telemetry = app_telemetry.clone();
        let quit_engine_host = app_engine_host.clone();
        cx.on_app_quit(move |_| {
            let stopped_host = quit_engine_host
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                .take();
            if let Some(host) = stopped_host {
                drop(host);
                quit_telemetry
                    .event(Level::Info, "engine_host_stop", None)
                    .emit();
            }
            let quit_telemetry = quit_telemetry.clone();
            async move {
                quit_telemetry.event(Level::Info, "gpui_stop", None).emit();
                let _ = quit_telemetry.flush(Duration::from_secs(1));
            }
        })
        .detach();
        let bounds = Bounds::centered(None, size(px(720.0), px(500.0)), cx);
        cx.open_window(
            WindowOptions {
                window_bounds: Some(WindowBounds::Windowed(bounds)),
                ..Default::default()
            },
            |window, cx| {
                if let Some(path) = ready_file.clone() {
                    // A created window is not a rendered window. Wait through two actual GPUI
                    // frames so font discovery/glyph uploads and the second paint have completed
                    // before the VM captures visual evidence.
                    window.on_next_frame(move |window, _| {
                        window.on_next_frame(move |_, _| {
                            let _ = std::fs::write(path, b"ready\n");
                        });
                        window.refresh();
                    });
                }
                cx.new(|_| StatusView {
                    snapshot: snapshot.clone(),
                })
            },
        )
        .expect("GPUI preview window should open");
        cx.activate(true);
        if let Some(milliseconds) = exit_after {
            let timer = cx
                .background_executor()
                .timer(Duration::from_millis(milliseconds));
            cx.spawn(async move |cx| {
                timer.await;
                let _ = cx.update(|cx| cx.quit());
            })
            .detach();
        }
    });
    if let Some(host) = engine_host
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
        .take()
    {
        drop(host);
        telemetry
            .event(Level::Info, "engine_host_stop", None)
            .emit();
    }
    let _ = telemetry.shutdown(Duration::from_secs(1));
    process.mark_clean();
    ExitCode::SUCCESS
}

fn engine_frame_limit() -> usize {
    std::env::var("MACOS_COMPUTER_USE_ENGINE_MAX_FRAME_BYTES")
        .ok()
        .and_then(|value| value.parse::<usize>().ok())
        .map(|value| value.clamp(256, DEFAULT_ENGINE_FRAME_BYTES))
        .unwrap_or(DEFAULT_ENGINE_FRAME_BYTES)
}
