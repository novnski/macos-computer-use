use gpui::{App, Application};
use mcu_engine::{DEFAULT_ENGINE_FRAME_BYTES, EngineSocketHost, LocalEngine, OperatorCommand};
use mcu_protocol::TraceContext;
use mcu_telemetry::{Level, Telemetry, TelemetryConfig};
use std::{
    path::PathBuf,
    process::ExitCode,
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};
mod abort_hotkey;
mod activity_settings;
mod cursor_color;
mod cursors;
mod dialogs;
mod journal;
mod login;
mod main_queue;
mod menu_art;
mod native_panels;
mod native_ui;
mod operator_menu;
mod power;
mod preferences;
mod presence;
mod presentation;
mod sounds;
mod startup;
mod status;
mod system_ui;
mod teach_panels;
mod window_shadow;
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
        ShowCapturePrivacy,
        AccessibilitySettings,
        ScreenRecordingSettings,
        Quit
    ]
);
fn main() -> ExitCode {
    if std::env::args().any(|a| a == "--clipboard-child") {
        std::process::exit(mcu_engine::clipboard_child());
    }
    if std::env::args().any(|a| a == "--screen-access-probe") {
        println!(
            "{}",
            if status::screen_access_granted() {
                "granted"
            } else {
                "denied"
            }
        );
        return ExitCode::SUCCESS;
    }
    if std::env::args().any(|a| a == "--pasteboard-lease-child") {
        std::process::exit(mcu_engine::clipboard_lease_child());
    }
    let arguments: Vec<_> = std::env::args().collect();
    if let Some(index) = arguments
        .iter()
        .position(|a| a == "--wait-for-engine-owner")
    {
        let Some(pid) = arguments
            .get(index + 1)
            .and_then(|s| s.parse::<i32>().ok())
            .filter(|p| *p > 1)
        else {
            return ExitCode::from(64);
        };
        let started = Instant::now();
        while unsafe { libc::kill(pid, 0) } == 0 {
            if started.elapsed() > Duration::from_secs(15) {
                eprintln!("Previous engine owner is still running; restart was not forced");
                return ExitCode::from(75);
            }
            std::thread::sleep(Duration::from_millis(50));
        }
    }
    let engine_only = arguments.iter().any(|a| a == "--engine-host");
    let private = if arguments.iter().any(|a| a == "--probe-json") {
        None
    } else {
        match startup::private_configuration(engine_only) {
            Ok(value) => value,
            Err(error) => {
                eprintln!("Startup configuration refused: {error}");
                return ExitCode::from(78);
            }
        }
    };
    let startup_admission =
        match mcu_engine::acquire_engine_startup_admission(Duration::from_secs(30)) {
            Ok(value) => value,
            Err(error) => {
                eprintln!("Startup admission refused: {error}");
                return ExitCode::from(78);
            }
        };
    let telemetry = match TelemetryConfig::new("mcu-app").and_then(Telemetry::start) {
        Ok(t) => t,
        Err(e) => {
            eprintln!("mcu-app telemetry setup failed: {e}");
            return ExitCode::from(70);
        }
    };
    let mut process = telemetry.process_guard();
    let engine = LocalEngine::new(telemetry.clone());
    if arguments.iter().any(|a| a == "--engine-host") {
        if std::env::var("MACOS_COMPUTER_USE_RUST_APP_PREVIEW").as_deref() != Ok("1") {
            eprintln!("Engine-only mode is reserved for VM migration E2E");
            return ExitCode::from(78);
        }
        let Some(socket) = std::env::var_os("MACOS_COMPUTER_USE_ENGINE_SOCKET").map(PathBuf::from)
        else {
            return ExitCode::from(64);
        };
        let host = match EngineSocketHost::start(socket, engine.clone(), engine_frame_limit()) {
            Ok(h) => h,
            Err(e) => {
                eprintln!("Engine host failed: {e}");
                return ExitCode::from(70);
            }
        };
        if let Err(error) = startup::release(startup_admission, &host, private.is_some()) {
            eprintln!("Startup receipt failed: {error}");
            return ExitCode::from(78);
        }
        // SIGTERM finalizes requested recordings (bounded), then ends this loop normally.
        if let Err(error) = mcu_engine::install_graceful_termination(engine.clone()) {
            eprintln!("Graceful termination unavailable: {error}");
        }
        telemetry
            .event(Level::Info, "engine_host_start", None)
            .emit();
        write_ready(&host.path().display().to_string());
        let stop = std::env::var_os("MACOS_COMPUTER_USE_STOP_FILE").map(PathBuf::from);
        let operator =
            std::env::var_os("MACOS_COMPUTER_USE_OPERATOR_CONTROL_FILE").map(PathBuf::from);
        let exit = std::env::var("MACOS_COMPUTER_USE_EXIT_AFTER_MS")
            .ok()
            .and_then(|s| s.parse::<u64>().ok());
        let start = Instant::now();
        while !stop.as_ref().is_some_and(|p| p.exists())
            && !engine.lifecycle_exit_ready()
            && !mcu_engine::termination_requested()
            && !exit.is_some_and(|ms| start.elapsed() >= Duration::from_millis(ms))
        {
            if let Some(path) = &operator
                && let Ok(source) = std::fs::read_to_string(path)
                && let Ok(command) = serde_json::from_str::<OperatorCommand>(&source)
            {
                // Removing the file is the receipt, so a caller that sees it gone sees the new state.
                engine.apply_operator_command(command);
                let _ = std::fs::remove_file(path);
            }
            // NSWorkspace's running and frontmost applications (and NSRunningApplication.isActive)
            // change only while the main run loop runs in a common mode. A bare sleep froze them
            // at first use, so this headless host missed apps launched or activated later.
            let tick = Instant::now();
            // SAFETY: runs the current (main) thread's run loop in its default mode for one tick.
            unsafe {
                core_foundation_sys::runloop::CFRunLoopRunInMode(
                    core_foundation_sys::runloop::kCFRunLoopDefaultMode,
                    0.02,
                    0,
                );
            }
            // A run loop without sources returns at once; never spin.
            if let Some(rest) = Duration::from_millis(20).checked_sub(tick.elapsed()) {
                std::thread::sleep(rest);
            }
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
        Ok(s) => s,
        Err(e) => {
            eprintln!("Native status failed: {e}");
            return ExitCode::from(70);
        }
    };
    if arguments.iter().any(|a| a == "--probe-json") {
        match serde_json::to_string(&snapshot) {
            Ok(s) => println!("{s}"),
            Err(e) => {
                eprintln!("Probe failed: {e}");
                return ExitCode::from(70);
            }
        }
        let _ = telemetry.shutdown(Duration::from_secs(1));
        process.mark_clean();
        return ExitCode::SUCCESS;
    }
    let socket = std::env::var_os("MACOS_COMPUTER_USE_ENGINE_SOCKET")
        .map(PathBuf::from)
        .unwrap_or_else(mcu_engine::default_engine_socket);
    engine.require_operator_presentation();
    let host = match EngineSocketHost::start(socket, engine.clone(), engine_frame_limit()) {
        Ok(h) => h,
        Err(e) => {
            eprintln!("Engine host failed: {e}");
            return ExitCode::from(70);
        }
    };
    if let Err(error) = startup::release(startup_admission, &host, private.is_some())
        .and_then(|()| startup::presentation_barrier(&host, private.is_some()))
    {
        eprintln!("Startup presentation admission failed: {error}");
        return ExitCode::from(78);
    }
    let host = Arc::new(Mutex::new(Some(host)));
    // SIGTERM finalizes requested recordings (bounded), then quits through the app's normal path.
    if let Err(error) = mcu_engine::install_graceful_termination(engine.clone()) {
        eprintln!("Graceful termination unavailable: {error}");
    }
    telemetry
        .event(Level::Info, "engine_host_start", None)
        .emit();
    telemetry.event(Level::Info, "gpui_start", None).emit();
    // A normal Quit reaches AppKit's terminate:, which exits the process right after GPUI's quit
    // observers (bounded at 100 ms) and never returns from Application::run. The quit observer
    // therefore finishes telemetry itself; the tail after run covers any other return.
    let process = Arc::new(Mutex::new(Some(process)));
    let app_process = process.clone();
    let app_host = host.clone();
    let app_telemetry = telemetry.clone();
    let show = arguments.iter().any(|a| a == "--show-setup")
        || (private.is_some()
            && std::env::var("MACOS_COMPUTER_USE_RUST_APP_PREVIEW").as_deref() == Ok("1"));
    let application = Application::new();
    application.on_reopen(|cx| {
        if let Some(mtm) = objc2::MainThreadMarker::new()
            && objc2_app_kit::NSApplication::sharedApplication(mtm).isActive()
            && let Some(ui) = cx.try_global::<native_ui::NativeUi>()
        {
            let _ = ui
                .sender()
                .unbounded_send(native_ui::Action::Page(native_ui::Page::Status));
        }
    });
    application.run(move |cx: &mut App| {
        if let Some(mtm) = objc2::MainThreadMarker::new() {
            let _ = objc2_app_kit::NSApplication::sharedApplication(mtm)
                .setActivationPolicy(objc2_app_kit::NSApplicationActivationPolicy::Accessory);
        }
        let quit_host = app_host.clone();
        let quit_telemetry = app_telemetry.clone();
        let quit_process = app_process.clone();
        cx.on_app_quit(move |cx| {
            let journal = cx
                .try_global::<presentation::SharedUi>()
                .map(|s| s.journal.clone());
            if let Some(host) = quit_host
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                .take()
            {
                drop(host);
                quit_telemetry
                    .event(Level::Info, "engine_host_stop", None)
                    .emit();
            }
            // Synchronous on purpose: GPUI drops the returned future after 100 ms and AppKit then
            // exits, so nothing after this observer is guaranteed to run.
            if let Some(journal) = journal {
                let (done, flushed) = std::sync::mpsc::channel();
                std::thread::spawn(move || {
                    let _ = done.send(journal.flush());
                });
                let _ = flushed.recv_timeout(Duration::from_secs(2));
            }
            quit_telemetry.event(Level::Info, "app_stop", None).emit();
            quit_telemetry.event(Level::Info, "gpui_stop", None).emit();
            // Dropping the guard drains the queue (bounded) and writes the terminal record.
            if let Some(mut process) = quit_process
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                .take()
            {
                process.mark_clean();
            }
            async {}
        })
        .detach();
        presentation::install(cx, engine.clone());
        let sender = native_ui::install(cx, engine.clone(), snapshot.clone(), private.is_some());
        if let Err(error) = main_queue::install(cx, engine.clone()) {
            eprintln!("Main queue initialization failed: {}", error.code());
            // Record the failure before quitting; the quit observer then finds no guard to mark.
            drop(
                app_process
                    .lock()
                    .unwrap_or_else(std::sync::PoisonError::into_inner)
                    .take(),
            );
            cx.quit();
            return;
        }
        for (pause, resume) in [(true, false), (false, true)] {
            let engine = engine.clone();
            let sender = sender.clone();
            if pause {
                cx.on_action(move |_: &Pause, _| {
                    engine.apply_operator_command(OperatorCommand::Pause);
                    let _ = sender.unbounded_send(native_ui::Action::Refresh);
                });
            } else if resume {
                cx.on_action(move |_: &Resume, _| {
                    engine.apply_operator_command(OperatorCommand::Resume);
                    let _ = sender.unbounded_send(native_ui::Action::Refresh);
                });
            }
        }
        let stop_engine = engine.clone();
        let stop_sender = sender.clone();
        cx.on_action(move |_: &StopAll, _| {
            stop_engine.apply_operator_command(OperatorCommand::StopAll);
            let _ = stop_sender.unbounded_send(native_ui::Action::Refresh);
        });
        let s = sender.clone();
        cx.on_action(move |_: &RefreshStatus, _| {
            let _ = s.unbounded_send(native_ui::Action::Refresh);
        });
        let s = sender.clone();
        cx.on_action(move |_: &ShowControl, _| {
            let _ = s.unbounded_send(native_ui::Action::Page(native_ui::Page::Status));
        });
        let s = sender.clone();
        cx.on_action(move |_: &ShowSettings, _| {
            let _ = s.unbounded_send(native_ui::Action::Page(native_ui::Page::General));
        });
        let s = sender.clone();
        cx.on_action(move |_: &ShowActivity, _| {
            let _ = s.unbounded_send(native_ui::Action::Page(native_ui::Page::Activity));
        });
        let s = sender.clone();
        cx.on_action(move |_: &ShowCapturePrivacy, _| {
            let _ = s.unbounded_send(native_ui::Action::Page(native_ui::Page::CapturePrivacy));
        });
        let s = sender.clone();
        cx.on_action(move |_: &Quit, _| {
            let _ = s.unbounded_send(native_ui::Action::Quit);
        });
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
                gpui::MenuItem::action("Capture Privacy…", ShowCapturePrivacy),
                gpui::MenuItem::action("Refresh status", RefreshStatus),
                gpui::MenuItem::separator(),
                gpui::MenuItem::action("Pause computer use", Pause),
                gpui::MenuItem::action("Resume computer use", Resume),
                gpui::MenuItem::action("Stop all computer use", StopAll),
                gpui::MenuItem::separator(),
                gpui::MenuItem::action("Quit Computer Use", Quit),
            ],
        }]);
        if show {
            let _ = sender.unbounded_send(native_ui::Action::Page(native_ui::Page::Status));
        }
        cx.spawn(async move |cx| {
            loop {
                cx.background_executor()
                    .timer(Duration::from_millis(100))
                    .await;
                if mcu_engine::termination_requested() {
                    let _ = cx.update(|cx| cx.quit());
                    break;
                }
            }
        })
        .detach();
        if private.is_some() && std::env::var_os("MACOS_COMPUTER_USE_READY_FILE").is_some() {
            cx.spawn(async move |cx| {
                cx.background_executor()
                    .timer(Duration::from_millis(200))
                    .await;
                write_ready("ready");
            })
            .detach();
        }
        if private.is_some()
            && let Some(path) = std::env::var_os("MACOS_COMPUTER_USE_STOP_FILE").map(PathBuf::from)
        {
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
        if private.is_some()
            && let Some(ms) = std::env::var("MACOS_COMPUTER_USE_EXIT_AFTER_MS")
                .ok()
                .and_then(|s| s.parse::<u64>().ok())
                .filter(|n| *n > 0)
        {
            cx.spawn(async move |cx| {
                cx.background_executor()
                    .timer(Duration::from_millis(ms))
                    .await;
                let _ = cx.update(|cx| cx.quit());
            })
            .detach();
        }
    });
    if let Some(host) = host
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
        .take()
    {
        drop(host);
    }
    let _ = telemetry.shutdown(Duration::from_secs(1));
    if let Some(mut process) = process
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
        .take()
    {
        process.mark_clean();
    }
    ExitCode::SUCCESS
}
fn write_ready(value: &str) {
    if let Some(path) = std::env::var_os("MACOS_COMPUTER_USE_READY_FILE") {
        let _ = std::fs::write(path, format!("{value}\n"));
    }
}
fn engine_frame_limit() -> usize {
    std::env::var("MACOS_COMPUTER_USE_ENGINE_MAX_FRAME_BYTES")
        .ok()
        .and_then(|s| s.parse::<usize>().ok())
        .map(|n| n.clamp(256, DEFAULT_ENGINE_FRAME_BYTES))
        .unwrap_or(DEFAULT_ENGINE_FRAME_BYTES)
}
