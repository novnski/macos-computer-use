//! User-only asynchronous AppKit sheets. No nested runModal while GPUI borrows its App.
use crate::native_ui::Action;
use futures::channel::mpsc::UnboundedSender;
use mcu_engine::LocalEngine;
use objc2::{MainThreadMarker, MainThreadOnly, rc::Weak};
use objc2_app_kit::{NSAlert, NSOpenPanel, NSSavePanel, NSTextField, NSWindow};
use objc2_foundation::{NSBundle, NSPoint, NSRect, NSSize, NSString};
use std::sync::Arc;
pub type ModalPermit = Arc<mcu_engine::OperatorModalGuard>;
#[derive(Clone, Copy)]
pub enum Edit {
    Sites,
    Retention,
}
#[derive(Clone, Copy)]
pub enum Confirmation {
    Clear,
    Reset,
}
fn prepare(
    engine: &LocalEngine,
    window: &NSWindow,
) -> Result<(MainThreadMarker, ModalPermit), String> {
    if window.attachedSheet().is_some() {
        return Err("Finish the open dialog first".into());
    }
    let mtm = MainThreadMarker::new().ok_or("Operator dialogs require the main thread")?;
    let permit = Arc::new(engine.operator_modal_guard().map_err(|e| e.to_string())?);
    Ok((mtm, permit))
}
pub fn text(
    engine: &LocalEngine,
    window: &NSWindow,
    sender: UnboundedSender<Action>,
    kind: Edit,
    title: &str,
    detail: &str,
    value: &str,
) -> Result<(), String> {
    let (mtm, permit) = prepare(engine, window)?;
    let alert = NSAlert::new(mtm);
    alert.setMessageText(&NSString::from_str(title));
    alert.setInformativeText(&NSString::from_str(detail));
    let field = NSTextField::initWithFrame(
        NSTextField::alloc(mtm),
        NSRect::new(NSPoint::new(0., 0.), NSSize::new(460., 72.)),
    );
    field.setStringValue(&NSString::from_str(value));
    alert.setAccessoryView(Some(&field));
    alert.addButtonWithTitle(&NSString::from_str("Save"));
    alert.addButtonWithTitle(&NSString::from_str("Cancel"));
    let block = block2::RcBlock::new(move |response: isize| {
        if response == 1000 {
            let _ = sender.unbounded_send(Action::TextEdited(
                kind,
                field.stringValue().to_string(),
                permit.clone(),
            ));
        }
    });
    alert.beginSheetModalForWindow_completionHandler(window, Some(&block));
    Ok(())
}
pub fn confirm(
    engine: &LocalEngine,
    window: &NSWindow,
    sender: UnboundedSender<Action>,
    kind: Confirmation,
    title: &str,
    detail: &str,
) -> Result<(), String> {
    let (mtm, permit) = prepare(engine, window)?;
    let alert = NSAlert::new(mtm);
    alert.setMessageText(&NSString::from_str(title));
    alert.setInformativeText(&NSString::from_str(detail));
    alert.addButtonWithTitle(&NSString::from_str(match kind {
        Confirmation::Clear => "Clear History",
        Confirmation::Reset => "Reset Settings",
    }));
    alert.addButtonWithTitle(&NSString::from_str("Cancel"));
    let block = block2::RcBlock::new(move |response: isize| {
        if response == 1000 {
            let _ = sender.unbounded_send(Action::Confirmed(kind, permit.clone()));
        }
    });
    alert.beginSheetModalForWindow_completionHandler(window, Some(&block));
    Ok(())
}
pub fn save(
    engine: &LocalEngine,
    window: &NSWindow,
    sender: UnboundedSender<Action>,
) -> Result<(), String> {
    let (mtm, permit) = prepare(engine, window)?;
    let panel = NSSavePanel::savePanel(mtm);
    panel.setNameFieldStringValue(&NSString::from_str("computer-use-activity.json"));
    let weak = Weak::from_retained(&panel);
    let block = block2::RcBlock::new(move |response: isize| {
        if response == 1
            && let Some(panel) = weak.load()
        {
            panel.orderOut(None);
            if let Some(path) = panel.URL().and_then(|url| url.path()) {
                let _ = sender
                    .unbounded_send(Action::ExportTo(path.to_string().into(), permit.clone()));
            }
        }
    });
    panel.beginSheetModalForWindow_completionHandler(window, &block);
    Ok(())
}
pub fn app(
    engine: &LocalEngine,
    window: &NSWindow,
    sender: UnboundedSender<Action>,
    capture: bool,
) -> Result<(), String> {
    let (mtm, permit) = prepare(engine, window)?;
    let panel = NSOpenPanel::openPanel(mtm);
    panel.setCanChooseFiles(true);
    panel.setCanChooseDirectories(false);
    panel.setAllowsMultipleSelection(false);
    panel.setTreatsFilePackagesAsDirectories(false);
    let weak = Weak::from_retained(&panel);
    let block = block2::RcBlock::new(move |response: isize| {
        if response != 1 {
            return;
        }
        let Some(panel) = weak.load() else {
            return;
        };
        panel.orderOut(None);
        let selected = panel
            .URL()
            .and_then(|url| url.path())
            .map(|path| path.to_string());
        let result = (|| {
            let path = selected.ok_or("Choose an application bundle")?;
            if !path.ends_with(".app") {
                return Err("Choose an .app bundle".to_owned());
            }
            let bundle = NSBundle::bundleWithPath(&NSString::from_str(&path))
                .ok_or("The selected application is unreadable")?;
            let key = bundle
                .bundleIdentifier()
                .map(|s| s.to_string())
                .or_else(|| bundle.executablePath().map(|s| format!("path:{}", s)))
                .ok_or("The selected application has no identity")?;
            let name = std::path::Path::new(&path)
                .file_stem()
                .map(|s| s.to_string_lossy().chars().take(120).collect::<String>())
                .unwrap_or_else(|| "App".into());
            Ok::<_, String>((key, name))
        })();
        match result {
            Ok((key, name)) => {
                let _ =
                    sender.unbounded_send(Action::AppChosen(key, name, capture, permit.clone()));
            }
            Err(error) => {
                let _ = sender.unbounded_send(Action::Notice(Err(error)));
            }
        }
    });
    panel.beginSheetModalForWindow_completionHandler(window, &block);
    Ok(())
}
