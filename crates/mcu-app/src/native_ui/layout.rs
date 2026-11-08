use super::*;
use objc2::sel;
use objc2_app_kit::{NSAccessibility, NSSegmentSwitchTracking, NSSegmentedControl, NSView};
use objc2_foundation::{NSArray, NSPoint, NSString};
impl NativeUi {
    pub(super) fn rebuild(&mut self) {
        let Some(mtm) = MainThreadMarker::new() else {
            return;
        };
        let Some(window) = self.window.clone() else {
            return;
        };
        if self.page != Page::Activity {
            self.table = None;
            self.table_view = None;
        }
        let size = window
            .contentView()
            .map(|v| v.bounds().size)
            .unwrap_or_else(|| objc2_foundation::NSSize::new(840., 660.));
        let root = NSView::initWithFrame(NSView::alloc(mtm), rect(0., 0., size.width, size.height));
        let setup = self.page == Page::Status;
        let mut retained = Vec::new();
        if setup {
            let mut sidebar = Form::new(self.sender.clone(), mtm);
            sidebar.title("Computer Use");
            sidebar.note("Setup");
            for (i, title, done) in [
                (1, "Accessibility", self.permissions.accessibility),
                (
                    2,
                    "Screen Recording",
                    self.permissions.screen_recording
                        && !self.permissions.screen_capture.unresolved,
                ),
                (3, "Browser · optional", !self.browsers.is_empty()),
            ] {
                sidebar.label(
                    &format!("setup.step.{i}"),
                    &format!("{} {title}", if done { "✓".into() } else { i.to_string() }),
                    13.,
                    false,
                );
            }
            sidebar.note("Your macOS choice is checked separately.");
            sidebar.page(Page::General, "Settings…");
            sidebar.page(Page::Activity, "Activity Timeline…");
            for view in sidebar.view.subviews().iter() {
                let frame = view.frame();
                view.setFrame(rect(
                    12.,
                    frame.origin.y + size.height - 1820.,
                    164.,
                    frame.size.height,
                ));
            }
            sidebar.view.setFrame(rect(0., 0., 184., size.height));
            root.addSubview(&sidebar.view);
            retained = sidebar.targets;
        } else if self.page != Page::CapturePrivacy {
            let target = Target::new(self.sender.clone(), Action::PickPage, mtm);
            let labels = NSArray::from_retained_slice(
                &["General", "Appearance", "Blocked", "Activity", "Advanced"]
                    .map(NSString::from_str),
            );
            let picker = unsafe {
                NSSegmentedControl::segmentedControlWithLabels_trackingMode_target_action(
                    &labels,
                    NSSegmentSwitchTracking::SelectOne,
                    Some(&target),
                    Some(sel!(invoke:)),
                    mtm,
                )
            };
            picker.setSelectedSegment(match self.page {
                Page::General => 0,
                Page::Appearance => 1,
                Page::Blocked => 2,
                Page::Activity => 3,
                Page::Advanced => 4,
                _ => 0,
            });
            picker.setFrame(rect((size.width - 540.) / 2., size.height - 48., 540., 30.));
            picker.setAccessibilityIdentifier(Some(&NSString::from_str("settings.pages")));
            root.addSubview(&picker);
            retained.push(target);
        }
        let mut form = Form::new(self.sender.clone(), mtm);
        self.fill(&mut form);
        if let Some(error) = &self.error {
            form.section("Status");
            form.note(error);
        }
        if let Some(error) = &self.status_error {
            form.section("Status check");
            form.note(error);
        }
        let height = form.finish();
        let (left, width, top) = if setup {
            (184., size.width - 184., size.height)
        } else {
            (
                ((size.width - 600.) / 2.).max(0.),
                600_f64.min(size.width),
                if self.page == Page::CapturePrivacy {
                    size.height
                } else {
                    size.height - 60.
                },
            )
        };
        let scroll =
            NSScrollView::initWithFrame(NSScrollView::alloc(mtm), rect(left, 0., width, top));
        scroll.setHasVerticalScroller(true);
        scroll.setDocumentView(Some(&form.view));
        root.addSubview(&scroll);
        form.view.scrollPoint(NSPoint::new(0., height));
        retained.extend(form.targets);
        self.targets = retained;
        let title = match self.page {
            Page::Status => "Computer Use",
            Page::Activity => "Activity Timeline",
            Page::CapturePrivacy => "Capture Privacy",
            _ => "Computer Use Settings",
        };
        window.setTitle(&NSString::from_str(title));
        // The legacy AX identifier keeps UI clients of the former Capture Privacy window working.
        let identifier =
            (self.page == Page::CapturePrivacy).then(|| NSString::from_str("consent-apps"));
        window.setAccessibilityIdentifier(identifier.as_deref());
        window.setContentView(Some(&root));
    }
}
