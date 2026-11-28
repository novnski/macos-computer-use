//! Shared AppKit controls and the commands they send to the operator event loop.
use futures::channel::mpsc::UnboundedSender;
use mcu_engine::Permissions;
use objc2::{
    DefinedClass, MainThreadMarker, MainThreadOnly, define_class, msg_send, rc::Retained,
    runtime::AnyObject, sel,
};
use objc2_app_kit::{
    NSAccessibility, NSButton, NSButtonType, NSColor, NSFont, NSMenuItem, NSPopUpButton,
    NSTextField, NSView, NSWindowDelegate,
};
use objc2_foundation::{
    NSNotification, NSObject, NSObjectProtocol, NSPoint, NSRect, NSSize, NSString,
};
use serde_json::Value;
use std::sync::Arc;

pub type ModalPermit = Arc<mcu_engine::OperatorModalGuard>;
#[derive(Clone, Copy)]
pub enum Confirmation {
    Clear,
    Reset,
}
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Page {
    Status,
    General,
    Appearance,
    Blocked,
    Activity,
    Advanced,
    CapturePrivacy,
}
#[derive(Clone)]
pub enum Action {
    Page(Page),
    PickPage,
    PickSetting(String),
    SettingsLoaded(u64, Result<Value, String>),
    Occlusion,
    Closed(u64),
    Refresh,
    Status(u64, Box<Result<crate::status::Status, String>>, Permissions),
    Setting(String, Value),
    Pause,
    Resume,
    Stop,
    StopTarget(String, String),
    Privacy(&'static str),
    ScreenRequest,
    ScreenVerify,
    Restart,
    Login(bool),
    ChooseApp(bool),
    AppChosen(String, String, bool, ModalPermit),
    RetentionEdited(String, ModalPermit),
    Confirmed(Confirmation, ModalPermit),
    ExportTo(std::path::PathBuf, ModalPermit),
    BlockApp(String, String, bool),
    NeverCapture(String, bool),
    Foreground(mcu_engine::ForegroundMode),
    Retention,
    Export,
    Clear,
    Reset,
    Filter,
    SessionFilter(Option<String>),
    AppFilter(Option<String>),
    Quit,
    Notice(Result<String, String>),
    TeachAnswer(String, String, String),
}
pub struct TargetState {
    pub sender: UnboundedSender<Action>,
    pub action: Action,
}
define_class!(
    #[unsafe(super(NSObject))]
    #[thread_kind = MainThreadOnly]
    #[ivars = TargetState]
    pub struct Target;
    impl Target {
        #[unsafe(method(invoke:))]
        fn invoke(&self, _sender: &AnyObject) {
            if let Action::PickSetting(key)=&self.ivars().action{
                let item:Option<Retained<NSMenuItem>>=unsafe{msg_send![_sender,selectedItem]};
                let value=item.and_then(|item|item.representedObject()).and_then(|value|value.downcast_ref::<NSString>().map(|s|s.to_string()));let Some(value)=value else{return;};
                let action=match key.as_str(){"_session"=>Action::SessionFilter((!value.is_empty()).then_some(value)),"_app"=>Action::AppFilter((!value.is_empty()).then_some(value)),"_foreground"=>Action::Foreground(match value.as_str(){"never"=>mcu_engine::ForegroundMode::Never,"when_idle"=>mcu_engine::ForegroundMode::WhenIdle,"always"=>mcu_engine::ForegroundMode::Always,_=>return}),_=>Action::Setting(key.clone(),serde_json::json!(value))};
                let _=self.ivars().sender.unbounded_send(action);return;
            }
            let action=if matches!(self.ivars().action,Action::PickPage){let index:isize=unsafe{msg_send![_sender,selectedSegment]};let Some(page)=[Page::General,Page::Appearance,Page::Blocked,Page::Activity,Page::Advanced].get(index as usize)else{return;};Action::Page(*page)}else{self.ivars().action.clone()};
            let _ = self.ivars().sender.unbounded_send(action);
        }
    }
    unsafe impl NSObjectProtocol for Target {}
    unsafe impl NSWindowDelegate for Target {
        #[unsafe(method(windowWillClose:))]
        fn closed(&self, _notification: &NSNotification) {
            let _ = self.ivars().sender.unbounded_send(self.ivars().action.clone());
        }
        #[unsafe(method(windowDidBecomeKey:))]
        fn became_key(&self, _notification: &NSNotification) {
            let _ = self.ivars().sender.unbounded_send(Action::Refresh);
        }
        #[unsafe(method(windowDidChangeOcclusionState:))]
        fn occlusion(&self,_notification:&NSNotification){let _=self.ivars().sender.unbounded_send(Action::Occlusion);}
        #[unsafe(method(windowDidResize:))]
        fn resized(&self,_notification:&NSNotification){let _=self.ivars().sender.unbounded_send(Action::Occlusion);}
    }
);
impl Target {
    pub fn new(
        sender: UnboundedSender<Action>,
        action: Action,
        mtm: MainThreadMarker,
    ) -> Retained<Self> {
        let this = Self::alloc(mtm).set_ivars(TargetState { sender, action });
        unsafe { msg_send![super(this), init] }
    }
}
pub fn rect(x: f64, y: f64, w: f64, h: f64) -> NSRect {
    NSRect::new(NSPoint::new(x, y), NSSize::new(w, h))
}
pub struct Form {
    pub view: Retained<NSView>,
    pub y: f64,
    pub targets: Vec<Retained<Target>>,
    sender: UnboundedSender<Action>,
    mtm: MainThreadMarker,
}
impl Form {
    pub fn new(sender: UnboundedSender<Action>, mtm: MainThreadMarker) -> Self {
        Self {
            view: NSView::initWithFrame(NSView::alloc(mtm), rect(0., 0., 600., 1800.)),
            y: 1768.,
            targets: Vec::new(),
            sender,
            mtm,
        }
    }
    pub fn label(&mut self, id: &str, text: &str, size: f64, muted: bool) {
        let field = NSTextField::wrappingLabelWithString(&NSString::from_str(text), self.mtm);
        field.setFrame(rect(24., self.y - 32., 548., 36.));
        field.setFont(Some(&NSFont::systemFontOfSize(size)));
        field.setPreferredMaxLayoutWidth(548.);
        field.sizeToFit();
        let height = field.frame().size.height.clamp(24., 120.);
        field.setFrame(rect(24., self.y - height, 548., height));
        let color = if muted {
            NSColor::secondaryLabelColor()
        } else {
            NSColor::labelColor()
        };
        field.setTextColor(Some(&color));
        field.setAccessibilityIdentifier(Some(&NSString::from_str(id)));
        self.view.addSubview(&field);
        self.y -= height + 8.;
    }
    pub fn title(&mut self, text: &str) {
        self.label("page.title", text, 24., false);
        self.y -= 8.;
    }
    pub fn note(&mut self, text: &str) {
        self.label("page.detail", text, 12., true);
    }
    pub fn button(&mut self, id: &str, title: &str, action: Action) {
        self.control(id, title, action, None);
    }
    pub fn popup(
        &mut self,
        id: &str,
        title: &str,
        values: &[(&str, &str)],
        selected: &str,
        key: &str,
    ) -> Retained<NSPopUpButton> {
        if !title.is_empty() {
            let label = NSTextField::labelWithString(&NSString::from_str(title), self.mtm);
            label.setFrame(rect(24., self.y - 25., 218., 22.));
            self.view.addSubview(&label);
        }
        let target = Target::new(
            self.sender.clone(),
            Action::PickSetting(key.into()),
            self.mtm,
        );
        let popup = NSPopUpButton::initWithFrame_pullsDown(
            NSPopUpButton::alloc(self.mtm),
            rect(246., self.y - 30., 326., 30.),
            false,
        );
        for (index, (value, label)) in values.iter().enumerate() {
            popup.addItemWithTitle(&NSString::from_str(label));
            if let Some(item) = popup.itemAtIndex(index as isize) {
                unsafe {
                    item.setRepresentedObject(Some(&NSString::from_str(value)));
                }
            }
            if *value == selected {
                popup.selectItemAtIndex(index as isize);
            }
        }
        unsafe {
            popup.setTarget(Some(&target));
            popup.setAction(Some(sel!(invoke:)));
        }
        popup.setAccessibilityIdentifier(Some(&NSString::from_str(id)));
        self.view.addSubview(&popup);
        self.targets.push(target);
        self.y -= 38.;
        popup
    }
    pub fn toggle_choice(
        &mut self,
        id: &str,
        title: &str,
        on: bool,
        key: &str,
        values: &[(&str, &str)],
        selected: &str,
    ) {
        let y = self.y;
        self.toggle(id, title, on);
        if let Some(button) = self.view.subviews().lastObject() {
            button.setFrame(rect(24., y - 30., 218., 30.));
        }
        self.y = y;
        self.popup(key, "", values, selected, key);
    }
    pub fn checkbox_row(&mut self, items: &[(&str, &str, Action, bool)]) {
        let y = self.y;
        for (index, (id, title, action, on)) in items.iter().enumerate() {
            self.y = y;
            self.control(id, title, action.clone(), Some(*on));
            if let Some(button) = self.view.subviews().lastObject() {
                button.setFrame(rect(24. + index as f64 * 110., y - 30., 108., 30.));
            }
        }
        self.y = y - 38.;
    }
    pub fn toggle(&mut self, id: &str, title: &str, on: bool) {
        self.control(
            id,
            title,
            Action::Setting(id.into(), serde_json::json!(!on)),
            Some(on),
        );
    }
    pub fn control(&mut self, id: &str, title: &str, action: Action, checked: Option<bool>) {
        let target = Target::new(self.sender.clone(), action, self.mtm);
        let button = unsafe {
            NSButton::buttonWithTitle_target_action(
                &NSString::from_str(title),
                Some(&target),
                Some(sel!(invoke:)),
                self.mtm,
            )
        };
        button.setFrame(rect(24., self.y - 30., 548., 30.));
        if let Some(on) = checked {
            button.setButtonType(NSButtonType::Switch);
            button.setState(if on { 1 } else { 0 });
        }
        button.setAccessibilityIdentifier(Some(&NSString::from_str(id)));
        self.view.addSubview(&button);
        self.targets.push(target);
        self.y -= 38.;
    }
    pub fn section(&mut self, text: &str) {
        self.y -= 12.;
        self.label("section", text, 16., false);
    }
    pub fn page(&mut self, page: Page, title: &str) {
        self.button(&format!("nav.{page:?}"), title, Action::Page(page));
    }
    pub fn finish(&mut self) -> f64 {
        let height = (1800. - self.y + 24.).max(660.);
        for child in self.view.subviews().iter() {
            let frame = child.frame();
            child.setFrame(rect(
                frame.origin.x,
                frame.origin.y + height - 1800.,
                frame.size.width,
                frame.size.height,
            ));
        }
        self.view.setFrame(rect(0., 0., 600., height));
        height
    }
}
