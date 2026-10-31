//! Native overlays never become key/main; teaching buttons accept the first click.
use objc2::{
    MainThreadMarker, MainThreadOnly, define_class, msg_send, rc::Retained, runtime::AnyObject, sel,
};
use objc2_app_kit::{
    NSBackingStoreType, NSBezierPath, NSButton, NSButtonType, NSColor, NSEvent, NSPanel, NSView,
    NSWindowStyleMask,
};
use objc2_foundation::{NSObjectProtocol, NSRect, NSString};
define_class!(
    #[unsafe(super(NSPanel))]
    #[thread_kind = MainThreadOnly]
    pub struct MCUPassivePanel;
    impl MCUPassivePanel{
        #[unsafe(method(canBecomeKeyWindow))]fn key(&self)->bool{false}
        #[unsafe(method(canBecomeMainWindow))]fn main(&self)->bool{false}
    }
    unsafe impl NSObjectProtocol for MCUPassivePanel{}
);
define_class!(
    #[unsafe(super(NSButton))]
    #[thread_kind = MainThreadOnly]
    pub struct MCUTeachButton;
    impl MCUTeachButton{
        #[unsafe(method(acceptsFirstMouse:))]fn first_mouse(&self,_event:Option<&NSEvent>)->bool{true}
    }
    unsafe impl NSObjectProtocol for MCUTeachButton{}
);
define_class!(
    #[unsafe(super(NSView))]
    #[thread_kind = MainThreadOnly]
    pub struct MCUTeachHighlight;
    impl MCUTeachHighlight{
        #[unsafe(method(drawRect:))]fn draw(&self,_dirty:NSRect){let bounds=self.bounds();let path=NSBezierPath::bezierPathWithRoundedRect_xRadius_yRadius(bounds,6.,6.);path.setLineWidth(3.);NSColor::controlAccentColor().colorWithAlphaComponent(0.95).setStroke();path.stroke();NSColor::controlAccentColor().colorWithAlphaComponent(0.08).setFill();path.fill();}
    }
    unsafe impl NSObjectProtocol for MCUTeachHighlight{}
);
pub fn panel(frame: NSRect, mtm: MainThreadMarker) -> Retained<NSPanel> {
    let panel: Retained<MCUPassivePanel> = unsafe {
        msg_send![MCUPassivePanel::alloc(mtm),initWithContentRect:frame, styleMask:NSWindowStyleMask::Borderless|NSWindowStyleMask::NonactivatingPanel, backing:NSBackingStoreType::Buffered, defer:false]
    };
    panel.setCollectionBehavior(
        objc2_app_kit::NSWindowCollectionBehavior::CanJoinAllSpaces
            | objc2_app_kit::NSWindowCollectionBehavior::FullScreenAuxiliary
            | objc2_app_kit::NSWindowCollectionBehavior::IgnoresCycle,
    );
    panel.into_super()
}
pub fn button(
    frame: NSRect,
    title: &str,
    target: &AnyObject,
    mtm: MainThreadMarker,
) -> Retained<NSButton> {
    let button: Retained<MCUTeachButton> =
        unsafe { msg_send![MCUTeachButton::alloc(mtm),initWithFrame:frame] };
    button.setTitle(&NSString::from_str(title));
    button.setButtonType(NSButtonType::MomentaryPushIn);
    unsafe {
        button.setTarget(Some(target));
        button.setAction(Some(sel!(invoke:)));
    }
    button.into_super()
}
pub fn highlight(frame: NSRect, mtm: MainThreadMarker) -> Retained<NSView> {
    let view: Retained<MCUTeachHighlight> =
        unsafe { msg_send![MCUTeachHighlight::alloc(mtm),initWithFrame:frame] };
    view.into_super()
}
