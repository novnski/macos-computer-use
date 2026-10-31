use std::{
    path::PathBuf,
    process::ExitCode,
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};

use gpui::{App, AppContext, Application, Bounds, WindowBounds, WindowOptions, px, size};
use mcu_engine::{
    DEFAULT_ENGINE_FRAME_BYTES, EngineSnapshot, EngineSocketHost, LocalEngine, OperatorCommand,
};
use mcu_protocol::TraceContext;
use mcu_telemetry::{Level, Telemetry, TelemetryConfig};

mod cursors;
mod dialogs;
mod journal;
mod login;
mod preferences;
mod presentation;
mod status;
mod system_ui;
mod ui;

gpui::actions!(
    computer_use,
    [
        Pause,
        Resume,
        StopAll,
        RefreshStatus,
        ShowControl,
        ShowSettings,
        ShowActivity,
        AccessibilitySettings,
        ScreenRecordingSettings,
        Quit
    ]
);

fn open_control(
    cx: &mut App,
    engine: LocalEngine,
    snapshot: EngineSnapshot,
    ready_file: Option<PathBuf>,
) -> gpui::WindowHandle<ui::ControlView> {
    let bounds = Bounds::centered(None, size(px(840.0), px(660.0)), cx);
    cx.open_window(
        WindowOptions {
            window_bounds: Some(WindowBounds::Windowed(bounds)),
            ..Default::default()
        },
        |window, cx| {
            if let Some(path) = ready_file {
                window.on_next_frame(move |window, _| {
                    window.on_next_frame(move |_, _| {
                        let _ = std::fs::write(path, b"ready\n");
                    });
                    window.refresh();
                });
            }
            cx.new(|cx| ui::ControlView::new(engine, snapshot, window, cx))
        },
    )
    .expect("control window should open")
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
    let socket = std::env::var_os("MACOS_COMPUTER_USE_ENGINE_SOCKET")
        .map(PathBuf::from)
        .unwrap_or_else(mcu_engine::default_engine_socket);
    let engine_host = match EngineSocketHost::start(socket, engine.clone(), engine_frame_limit()) {
        Ok(host) => {
            telemetry
                .event(Level::Info, "engine_host_start", None)
                .emit();
            Some(host)
        }
        Err(error) => {
            eprintln!("mcu-app headed engine host failed: {error}");
            return ExitCode::from(70);
        }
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
        cx.on_app_quit(move |cx| {
            let journal = cx
                .try_global::<presentation::SharedUi>()
                .map(|state| state.journal.clone());
            let executor = cx.background_executor().clone();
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
                if let Some(journal) = journal {
                    let flush = executor.spawn(async move { journal.flush() });
                    let _ = futures::future::select(flush, executor.timer(Duration::from_secs(2)))
                        .await;
                }
                quit_telemetry.event(Level::Info, "gpui_stop", None).emit();
                let _ = quit_telemetry.flush(Duration::from_secs(1));
            }
        })
        .detach();
        presentation::install(cx, engine.clone());
        let handle = open_control(cx, engine.clone(), snapshot.clone(), ready_file.clone());
        let window = std::rc::Rc::new(std::cell::RefCell::new(handle));
        for (pause, resume) in [(true, false), (false, true)] {
            let engine = engine.clone();
            let window = window.clone();
            if pause {
                cx.on_action(move |_: &Pause, cx| {
                    engine.apply_operator_command(OperatorCommand::Pause);
                    let _ = window
                        .borrow()
                        .update(cx, |view, _, cx| view.sync_operator(cx));
                });
            } else if resume {
                cx.on_action(move |_: &Resume, cx| {
                    engine.apply_operator_command(OperatorCommand::Resume);
                    let _ = window
                        .borrow()
                        .update(cx, |view, _, cx| view.sync_operator(cx));
                });
            }
        }
        let stop_engine = engine.clone();
        let stop_window = window.clone();
        cx.on_action(move |_: &StopAll, cx| {
            stop_engine.apply_operator_command(OperatorCommand::StopAll);
            let _ = stop_window
                .borrow()
                .update(cx, |view, _, cx| view.sync_operator(cx));
        });
        let refresh_window = window.clone();
        cx.on_action(move |_: &RefreshStatus, cx| {
            let _ = refresh_window
                .borrow()
                .update(cx, |view, _, cx| view.refresh(cx));
        });
        for (activity, page) in [(false, ui::Page::General), (true, ui::Page::Activity)] {
            let window = window.clone();
            let engine = engine.clone();
            let snapshot = snapshot.clone();
            if activity {
                cx.on_action(move |_: &ShowActivity, cx| {
                    if window.borrow().update(cx, |_, _, _| ()).is_err() {
                        *window.borrow_mut() =
                            open_control(cx, engine.clone(), snapshot.clone(), None);
                    }
                    let _ = window.borrow().update(cx, |view, window, cx| {
                        window.activate_window();
                        view.show_page(page, cx);
                    });
                    cx.activate(true);
                });
            } else {
                cx.on_action(move |_: &ShowSettings, cx| {
                    if window.borrow().update(cx, |_, _, _| ()).is_err() {
                        *window.borrow_mut() =
                            open_control(cx, engine.clone(), snapshot.clone(), None);
                    }
                    let _ = window.borrow().update(cx, |view, window, cx| {
                        window.activate_window();
                        view.show_page(page, cx);
                    });
                    cx.activate(true);
                });
            }
        }
        cx.on_action(move |_: &ShowControl, cx| {
            let missing = {
                let handle = *window.borrow();
                handle.update(cx, |_, _, _| ()).is_err()
            };
            if missing {
                *window.borrow_mut() = open_control(cx, engine.clone(), snapshot.clone(), None);
            }
            let _ = window.borrow().update(cx, |view, window, cx| {
                window.activate_window();
                view.show_page(ui::Page::Status, cx);
            });
            cx.activate(true);
        });
        cx.on_action(|_: &Quit, cx| cx.quit());
        cx.on_action(|_: &AccessibilitySettings, cx| {
            cx.open_url(
                "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility",
            )
        });
        cx.on_action(|_: &ScreenRecordingSettings, cx| {
            cx.open_url(
                "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture",
            )
        });
        cx.bind_keys([
            gpui::KeyBinding::new("cmd-shift-p", Pause, None),
            gpui::KeyBinding::new("cmd-shift-r", Resume, None),
            gpui::KeyBinding::new("cmd-.", StopAll, None),
            gpui::KeyBinding::new("cmd-q", Quit, None),
            gpui::KeyBinding::new("cmd-,", ShowSettings, None),
        ]);
        cx.set_menus(vec![gpui::Menu {
            name: "Computer Use".into(),
            items: vec![
                gpui::MenuItem::action("Permissions and control…", ShowControl),
                gpui::MenuItem::action("Settings…", ShowSettings),
                gpui::MenuItem::action("Activity Timeline…", ShowActivity),
                gpui::MenuItem::action("Refresh status", RefreshStatus),
                gpui::MenuItem::action("Open Accessibility Settings", AccessibilitySettings),
                gpui::MenuItem::action("Open Screen Recording Settings", ScreenRecordingSettings),
                gpui::MenuItem::separator(),
                gpui::MenuItem::action("Pause computer use", Pause),
                gpui::MenuItem::action("Resume computer use", Resume),
                gpui::MenuItem::action("Stop all computer use", StopAll),
                gpui::MenuItem::separator(),
                gpui::MenuItem::action("Quit Computer Use", Quit),
            ],
        }]);
        cx.activate(true);
        // The preview harness owns this optional lifetime file in both headed and
        // engine-only modes. No polling task exists in a normal launch without it.
        if let Some(path) = std::env::var_os("MACOS_COMPUTER_USE_STOP_FILE").map(PathBuf::from) {
            cx.spawn(async move |cx| {
                loop {
                    cx.background_executor()
                        .timer(Duration::from_millis(100))
                        .await;
                    if path.exists() {
                        let _ = cx.update(|cx| cx.quit());
                        break;
                    }
                }
            })
            .detach();
        }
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
