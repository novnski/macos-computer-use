//! The 6C menu. Rows are built on menu open; native NSMenuItems provide keyboard and VoiceOver actions.
use crate::native_ui::{
    Action, Page,
    widgets::{Target, rect},
};
use futures::channel::mpsc::UnboundedSender;
use mcu_engine::{ActivityTask, LocalEngine, OperatorStatus};
use objc2::{
    DefinedClass, MainThreadMarker, MainThreadOnly, define_class, msg_send, rc::Retained,
    runtime::ProtocolObject, sel,
};
use objc2_app_kit::{
    NSColor, NSEventModifierFlags, NSFont, NSMenu, NSMenuDelegate, NSMenuItem, NSTextField, NSView,
};
use objc2_foundation::{NSObject, NSObjectProtocol, NSString};
use serde_json::{Value, json};
use std::{
    cell::{Cell, RefCell},
    time::{Duration, Instant},
};
#[derive(Clone)]
pub enum Kind {
    /// The header: a view that only shows the state.
    State,
    Section,
    /// A view with the client and what it is doing. Never a command: see `Command`.
    Agent,
    /// Accessibility, VoiceOver and the keyboard press a view without running its action, so every
    /// command is a standard item.
    Command(Action, &'static str),
    App,
    Note,
    Separator,
}
#[derive(Clone)]
pub struct Row {
    pub title: String,
    pub detail: Option<String>,
    pub kind: Kind,
    pub submenu: Vec<Row>,
}
impl Row {
    fn new(title: &str, detail: Option<String>, kind: Kind) -> Self {
        Self {
            title: title.into(),
            detail,
            kind,
            submenu: Vec::new(),
        }
    }
    fn custom_view(&self) -> bool {
        matches!(self.kind, Kind::State | Kind::Agent)
    }
    fn enabled(&self) -> bool {
        matches!(self.kind, Kind::Command(..) | Kind::App)
    }
    /// What forces a rebuild. Text that only ticks (durations, state) is updated in place.
    fn structure(&self) -> String {
        let kind = match &self.kind {
            Kind::Command(..) => "command",
            Kind::State => "state",
            Kind::Section => "section",
            Kind::Agent => "agent",
            Kind::App => "app",
            Kind::Note => "note",
            Kind::Separator => "separator",
        };
        format!("{kind}:{}", self.title)
    }
}
pub struct MenuState {
    engine: LocalEngine,
    sender: UnboundedSender<Action>,
    targets: RefCell<Vec<Retained<Target>>>,
    open: Cell<bool>,
    updated: Cell<Instant>,
    menu: RefCell<Option<Retained<NSMenu>>>,
    structure: RefCell<Vec<String>>,
    details: RefCell<Vec<Retained<NSTextField>>>,
}
define_class!(
    #[unsafe(super(NSObject))]
    #[thread_kind = MainThreadOnly]
    #[ivars = MenuState]
    pub struct MenuDelegate;
    unsafe impl NSObjectProtocol for MenuDelegate {}
    unsafe impl NSMenuDelegate for MenuDelegate {
        #[unsafe(method(menuNeedsUpdate:))]
        fn needs_update(&self, menu: &NSMenu) {
            self.rebuild(menu);
        }
        #[unsafe(method(menuDidClose:))]
        fn closed(&self, _menu: &NSMenu) {
            self.ivars().open.set(false);
        }
        #[unsafe(method(menuWillOpen:))]
        fn opened(&self, _menu: &NSMenu) {
            self.ivars().open.set(true);
        }
    }
);
impl MenuDelegate {
    pub fn new(
        engine: LocalEngine,
        sender: UnboundedSender<Action>,
        mtm: MainThreadMarker,
    ) -> Retained<Self> {
        let this = Self::alloc(mtm).set_ivars(MenuState {
            engine,
            sender,
            targets: RefCell::new(Vec::new()),
            open: Cell::new(false),
            updated: Cell::new(Instant::now()),
            menu: RefCell::new(None),
            structure: RefCell::new(Vec::new()),
            details: RefCell::new(Vec::new()),
        });
        unsafe { msg_send![super(this), init] }
    }
    pub fn menu(&self) -> Retained<NSMenu> {
        let menu = NSMenu::new(MainThreadMarker::new().expect("main thread"));
        menu.setDelegate(Some(ProtocolObject::from_ref(self)));
        self.rebuild(&menu);
        *self.ivars().menu.borrow_mut() = Some(menu.clone());
        menu
    }
    pub fn is_open(&self) -> bool {
        self.ivars().open.get()
    }
    pub fn refresh_open(&self) {
        if self.is_open() && self.ivars().updated.get().elapsed() >= Duration::from_secs(1) {
            self.ivars().updated.set(Instant::now());
            if let Some(menu) = self.ivars().menu.borrow().as_ref() {
                self.rebuild(menu);
            }
        }
    }
    fn add(&self, menu: &NSMenu, row: &Row) {
        let mtm = MainThreadMarker::new().expect("main thread");
        let title = NSString::from_str(&row.title);
        if matches!(row.kind, Kind::Separator) {
            menu.addItem(&NSMenuItem::separatorItem(mtm));
            return;
        }
        if matches!(row.kind, Kind::Section) {
            menu.addItem(&NSMenuItem::sectionHeaderWithTitle(&title, mtm));
            return;
        }
        let key = match row.kind {
            Kind::Command(_, key) => key,
            _ => "",
        };
        let action = matches!(row.kind, Kind::Command(..)).then_some(sel!(invoke:));
        let item = unsafe {
            NSMenuItem::initWithTitle_action_keyEquivalent(
                NSMenuItem::alloc(mtm),
                &title,
                action,
                &NSString::from_str(key),
            )
        };
        if let Kind::Command(command, _) = &row.kind {
            let target = Target::new(self.ivars().sender.clone(), command.clone(), mtm);
            unsafe { item.setTarget(Some(&target)) };
            self.ivars().targets.borrow_mut().push(target);
            if key == "." {
                // The same chord as the global abort hotkey.
                item.setKeyEquivalentModifierMask(
                    NSEventModifierFlags::Command
                        | NSEventModifierFlags::Control
                        | NSEventModifierFlags::Option,
                );
            }
        } else {
            item.setEnabled(false);
        }
        if row.custom_view() {
            let (view, detail) = text_row(&row.title, row.detail.as_deref().unwrap_or(""), mtm);
            item.setView(Some(&view));
            self.ivars().details.borrow_mut().push(detail);
        } else if let Some(detail) = &row.detail {
            item.setToolTip(Some(&NSString::from_str(detail)));
        }
        if !row.submenu.is_empty() {
            let submenu = NSMenu::new(mtm);
            submenu.setAutoenablesItems(false);
            for child in &row.submenu {
                self.add(&submenu, child);
            }
            item.setEnabled(true);
            item.setSubmenu(Some(&submenu));
        }
        menu.addItem(&item);
    }
    fn rebuild(&self, menu: &NSMenu) {
        let state = self.ivars();
        let rows = rows(
            &state.engine.operator_overview(),
            &state.engine.operator_activity_tasks(),
            &state.engine.automation_prompts_cached(),
            mcu_engine::now_ms(),
        );
        let structure = rows.iter().map(Row::structure).collect::<Vec<_>>();
        if *state.structure.borrow() == structure && menu.numberOfItems() as usize == rows.len() {
            // Same rows: refresh the text in place, so an open submenu stays open and a press lands.
            let mut details = state.details.borrow().clone().into_iter();
            for (item, row) in menu.itemArray().iter().zip(&rows) {
                if row.custom_view() {
                    if let Some(field) = details.next() {
                        field.setStringValue(&NSString::from_str(
                            row.detail.as_deref().unwrap_or(""),
                        ));
                    }
                } else if let Some(detail) = &row.detail {
                    item.setToolTip(Some(&NSString::from_str(detail)));
                    if let Some(note) = item.submenu().and_then(|menu| menu.itemAtIndex(0)) {
                        note.setTitle(&NSString::from_str(detail));
                    }
                }
            }
            return;
        }
        menu.removeAllItems();
        state.targets.borrow_mut().clear();
        state.details.borrow_mut().clear();
        menu.setAutoenablesItems(false);
        for row in &rows {
            self.add(menu, row);
        }
        *state.structure.borrow_mut() = structure;
    }
}
/// Real text fields, so VoiceOver and Accessibility read the state the row draws.
fn text_row(
    title: &str,
    detail: &str,
    mtm: MainThreadMarker,
) -> (Retained<NSView>, Retained<NSTextField>) {
    let view = NSView::initWithFrame(NSView::alloc(mtm), rect(0., 0., 260., 38.));
    let label = |text: &str, frame, size: f64, weight: bool, secondary: bool| {
        let field = NSTextField::labelWithString(&NSString::from_str(text), mtm);
        field.setFrame(frame);
        let font = if weight {
            NSFont::boldSystemFontOfSize(size)
        } else {
            NSFont::systemFontOfSize(size)
        };
        field.setFont(Some(&font));
        if secondary {
            field.setTextColor(Some(&NSColor::secondaryLabelColor()));
        }
        view.addSubview(&field);
        field
    };
    label(title, rect(14., 19., 236., 16.), 13., true, false);
    let detail = label(detail, rect(14., 3., 236., 15.), 11., false, true);
    (view, detail)
}
fn elapsed(ms: u64) -> String {
    let minutes = ms / 60_000;
    if minutes < 1 {
        "under a minute".into()
    } else if minutes < 60 {
        format!("{minutes} min")
    } else {
        format!("{} h {} min", minutes / 60, minutes % 60)
    }
}
fn command(title: &str, key: &'static str, action: Action) -> Row {
    Row::new(title, None, Kind::Command(action, key))
}
/// The whole 6C menu as data: AppKit is built from it only on open, and `feedback` reads it without
/// touching AppKit while the menu is closed.
pub fn rows(
    status: &OperatorStatus,
    tasks: &[ActivityTask],
    prompts: &[Value],
    now: u64,
) -> Vec<Row> {
    // macOS's Automation prompt for the Scripts helper waits for the user; nothing answers it.
    let prompt_targets = prompts
        .iter()
        .map(|prompt| prompt["target"].as_str().unwrap_or("an app").to_owned())
        .collect::<Vec<_>>();
    let mut tasks = tasks.to_vec();
    tasks.sort_by_key(|t| t.started_ms);
    let mut sessions: Vec<(String, String, u64)> = Vec::new();
    for task in &tasks {
        if !sessions
            .iter()
            .any(|(session, ..)| *session == task.session)
        {
            sessions.push((task.session.clone(), task.client.clone(), task.started_ms));
        }
    }
    let state = if status.stopped_all {
        "Stopped · resume to allow new tasks".to_owned()
    } else if status.paused {
        "Paused · no input until you resume".to_owned()
    } else if let Some(target) = prompt_targets.first() {
        format!("Waiting for you · answer the macOS prompt about {target}")
    } else if sessions.len() == 1 {
        "1 agent working".to_owned()
    } else if !sessions.is_empty() {
        format!("{} agents working", sessions.len())
    } else {
        "No agents working".to_owned()
    };
    let mut out = vec![
        Row::new("Computer Use", Some(state), Kind::State),
        if status.paused {
            command("Resume computer use", "", Action::Resume)
        } else {
            command("Pause computer use", "", Action::Pause)
        },
        Row::new("", None, Kind::Separator),
    ];
    if !prompt_targets.is_empty() {
        out.push(Row::new("Waiting for you", None, Kind::Section));
        for target in &prompt_targets {
            out.push(Row::new(
                &format!("Answer the macOS prompt to let scripts control {target}"),
                None,
                Kind::Note,
            ));
        }
    }
    if !sessions.is_empty() {
        out.push(Row::new("Agents", None, Kind::Section));
    }
    for (session, client, started) in &sessions {
        let apps = tasks
            .iter()
            .filter(|t| t.session == *session)
            .filter_map(|t| t.app_name.clone())
            .collect::<Vec<_>>()
            .join(", ");
        let time = elapsed(now.saturating_sub(*started));
        let detail = if status.paused {
            "Paused".to_owned()
        } else if apps.is_empty() {
            time
        } else {
            format!("{apps} · {time}")
        };
        out.push(Row::new(client, Some(detail), Kind::Agent));
        for task in tasks.iter().filter(|t| t.session == *session) {
            let Some(key) = task.target_key.clone() else {
                continue;
            };
            let name = task.app_name.clone().unwrap_or_else(|| "App".into());
            let activity = if status.paused {
                "Paused"
            } else if task.in_flight > 0 {
                "Working…"
            } else {
                "Idle"
            };
            let detail = format!(
                "{activity} · {}",
                elapsed(now.saturating_sub(task.started_ms))
            );
            let mut row = Row::new(&name, Some(detail.clone()), Kind::App);
            row.submenu = vec![
                Row::new(&detail, None, Kind::Note),
                Row::new("", None, Kind::Separator),
                command(
                    &format!("Stop using {name}"),
                    "",
                    Action::StopTarget(key, name.clone()),
                ),
            ];
            out.push(row);
        }
    }
    if !status.stopped_targets.is_empty() {
        out.push(Row::new("Stopped by you", None, Kind::Section));
        for target in &status.stopped_targets {
            let count = target.sessions.len();
            let detail = if count == 1 {
                "Stopped for its running task".to_owned()
            } else {
                format!("Stopped for {count} running tasks")
            };
            out.push(Row::new(&target.name, Some(detail), Kind::Note));
        }
    }
    if sessions.is_empty() && status.stopped_targets.is_empty() && prompt_targets.is_empty() {
        out.push(Row::new("No agents are working", None, Kind::Note));
    }
    out.push(Row::new("", None, Kind::Separator));
    out.push(command("Stop all computer use", ".", Action::Stop));
    out.push(Row::new("", None, Kind::Separator));
    out.push(command(
        "Activity Timeline…",
        "",
        Action::Page(Page::Activity),
    ));
    out.push(command("Settings…", ",", Action::Page(Page::General)));
    out.push(command(
        "Capture Privacy…",
        "",
        Action::Page(Page::CapturePrivacy),
    ));
    out.push(Row::new("", None, Kind::Separator));
    out.push(command(
        "Permissions and setup…",
        "",
        Action::Page(Page::Status),
    ));
    out.push(Row::new("", None, Kind::Separator));
    out.push(command("Quit Computer Use", "q", Action::Quit));
    out
}
pub fn rows_json(rows: &[Row]) -> Vec<Value> {
    rows.iter()
        .map(|row| {
            let mut value = json!({"title":row.title,"enabled":row.enabled()});
            match row.kind {
                Kind::Separator => value["separator"] = json!(true),
                Kind::Section => value["sectionHeader"] = json!(true),
                _ => {}
            }
            if row.custom_view() {
                value["customView"] = json!(true);
            }
            if let Some(detail) = &row.detail {
                value["detail"] = json!(detail);
            }
            if !row.submenu.is_empty() {
                value["submenu"] = json!(rows_json(&row.submenu));
            }
            value
        })
        .collect()
}
