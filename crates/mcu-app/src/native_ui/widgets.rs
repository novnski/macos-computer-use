use super::{Action, Page};
use futures::channel::mpsc::UnboundedSender;
use objc2::{
    ClassType, DefinedClass, MainThreadMarker, MainThreadOnly, define_class, msg_send,
    rc::Retained, runtime::AnyObject, sel,
};
use objc2_app_kit::{
    NSAccessibility, NSButton, NSButtonType, NSColor, NSFont, NSTextField, NSView, NSWindowDelegate,
};
use objc2_foundation::{
    NSNotification, NSObject, NSObjectProtocol, NSPoint, NSRect, NSSize, NSString,
};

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
        unsafe {
            msg_send![
                Self::alloc(mtm).set_ivars(TargetState { sender, action }),
                init
            ]
        }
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
        let field = NSTextField::labelWithString(&NSString::from_str(text), self.mtm);
        field.setFrame(rect(24., self.y - 32., 548., 36.));
        field.setFont(Some(&NSFont::systemFontOfSize(size)));
        field.setTextColor(Some(&if muted {
            NSColor::secondaryLabelColor()
        } else {
            NSColor::labelColor()
        }));
        field.setAccessibilityIdentifier(Some(&NSString::from_str(id)));
        self.view.addSubview(&field);
        self.y -= 40.;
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
