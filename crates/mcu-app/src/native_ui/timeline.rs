use super::*;
use objc2::{AnyThread, DefinedClass, define_class, msg_send, runtime::AnyObject};
use objc2_app_kit::{
    NSAccessibility, NSSavePanel, NSTableColumn, NSTableView, NSTableViewDataSource,
};
use objc2_foundation::{NSInteger, NSObject, NSObjectProtocol, NSString};

pub struct Rows {
    rows: Vec<Vec<String>>,
}
define_class!(
    #[unsafe(super(NSObject))]
    #[thread_kind = MainThreadOnly]
    #[ivars = Rows]
    pub struct TableSource;
    unsafe impl NSObjectProtocol for TableSource {}
    unsafe impl NSTableViewDataSource for TableSource {
        #[unsafe(method(numberOfRowsInTableView:))]
        fn count(&self, _table: &NSTableView) -> NSInteger {
            self.ivars().rows.len() as NSInteger
        }
        #[unsafe(method(tableView:objectValueForTableColumn:row:))]
        fn value(
            &self,
            _table: &NSTableView,
            column: Option<&NSTableColumn>,
            row: NSInteger,
        ) -> Option<Retained<AnyObject>> {
            let index = column?.identifier().to_string().parse::<usize>().ok()?;
            let text = self
                .ivars()
                .rows
                .get(usize::try_from(row).ok()?)?
                .get(index)?;
            Some(unsafe { Retained::cast_unchecked(NSString::from_str(text)) })
        }
    }
);
impl NativeUi {
    pub(super) fn activity(&mut self, f: &mut Form) {
        f.title("Activity Timeline");
        let rows = self.journal.rows();
        let cutoff = mcu_engine::now_ms().saturating_sub(7 * 86_400_000);
        let week: Vec<_> = rows.iter().filter(|r| r.started_ms >= cutoff).collect();
        let sessions = week
            .iter()
            .map(|r| r.session.as_str())
            .collect::<std::collections::HashSet<_>>()
            .len();
        let refusals = week
            .iter()
            .filter(|r| r.state == "failed" || r.state == "refused")
            .count();
        f.label(
            "activity.overview",
            &format!(
                "This week: {} actions · {sessions} sessions · {refusals} refusals",
                week.len()
            ),
            14.,
            false,
        );
        f.note(&format!(
            "{} retained entries · {} bytes on disk",
            rows.len(),
            self.journal.storage_bytes()
        ));
        for (key, title) in [
            ("enabled", "Record activity metadata"),
            ("thumbnails", "Save redacted target-window thumbnails"),
            ("displayAwakeAllowed", "Allow agents to keep the display on"),
        ] {
            self.setting(f, key, title);
        }
        f.note("Thumbnails are off by default, at most 320 pixels, and deleted with their entry.");
        f.button(
            "activity.retention",
            &format!("Retention: {} days…", self.settings["maxAgeDays"]),
            Action::Retention,
        );
        f.button("activity.export", "Export…", Action::Export);
        f.button("activity.clear", "Clear History…", Action::Clear);
        f.button(
            "activity.filter",
            if self.failed_only {
                "Show all"
            } else {
                "Show failures"
            },
            Action::Filter,
        );
        if let Some(error) = self.journal.error() {
            f.note(&format!("Storage error: {error}"));
        }
        let data = rows
            .iter()
            .rev()
            .filter(|r|self.activity_session.as_ref().is_none_or(|s|*s==r.session)&&self.activity_app.as_ref().is_none_or(|a|r.app_name.as_ref()==Some(a)||r.target_key.as_ref()==Some(a)))
            .filter(|r| {
                !self.failed_only
                    || r.state == "failed"
                    || r.state == "refused"
                    || r.delivery == "unknown"
            })
            .map(|r| {
                vec![
                    r.operation.clone(),
                    r.app_name.clone().unwrap_or_else(|| "System".into()),
                    r.state.clone(),
                    format!("{} ms · {}", r.duration_ms, r.delivery),
                ]
            })
            .collect::<Vec<_>>();
        f.label("activity.count",&format!("{} actions",data.len()),13.,false);
        let mtm = MainThreadMarker::new().expect("native UI main thread");
        let source: Retained<TableSource> =
            unsafe { msg_send![TableSource::alloc(mtm).set_ivars(Rows { rows: data }), init] };
        let table = NSTableView::initWithFrame(NSTableView::alloc(mtm), rect(0., 0., 548., 360.));
        for (index, title, width) in [
            (0, "Action", 140.),
            (1, "App", 110.),
            (2, "Result", 95.),
            (3, "Delivery", 190.),
        ] {
            let column = NSTableColumn::initWithIdentifier(
                NSTableColumn::alloc(),
                &NSString::from_str(&index.to_string()),
            );
            column.setTitle(&NSString::from_str(title));
            column.setWidth(width);
            table.addTableColumn(&column);
        }
        unsafe {
            table.setDataSource(Some(ProtocolObject::from_ref(&*source)));
        }
        table.setAccessibilityIdentifier(Some(&NSString::from_str("activity.table")));
        table.setRowHeight(28.);
        table.reloadData();
        self.table_view=Some(table.clone());
        let scroll = NSScrollView::initWithFrame(
            NSScrollView::alloc(mtm),
            rect(24., f.y - 360., 548., 360.),
        );
        scroll.setHasVerticalScroller(true);
        scroll.setDocumentView(Some(&table));
        f.view.addSubview(&scroll);
        f.y -= 372.;
        self.table = Some(source);
    }
    pub(super) fn export(&mut self, cx: &mut App) {
        let Some(mtm) = MainThreadMarker::new() else {
            return;
        };
        let panel = NSSavePanel::savePanel(mtm);
        panel.setNameFieldStringValue(&NSString::from_str("computer-use-activity.json"));
        if panel.runModal() != 1 {
            return;
        }
        let Some(path) = panel
            .URL()
            .and_then(|u| u.path())
            .map(|s| std::path::PathBuf::from(s.to_string()))
        else {
            return;
        };
        let journal = self.journal.clone();
        let sender = self.sender.clone();
        cx.background_executor()
            .spawn(async move {
                let result = journal
                    .export_to(&path)
                    .map(|()| format!("Export saved to {}", path.display()));
                let _ = sender.unbounded_send(Action::Notice(result));
            })
            .detach();
    }
    pub(super) fn clear(&mut self, cx: &mut App) {
        if !crate::dialogs::confirm(
            "Clear activity history?",
            "This deletes retained metadata and every thumbnail. Your settings are kept.",
        ) {
            return;
        }
        self.engine.clear_activity();
        let journal = self.journal.clone();
        let sender = self.sender.clone();
        cx.background_executor()
            .spawn(async move {
                journal.clear();
                let result = journal
                    .error()
                    .map_or_else(|| Ok("Activity history cleared".into()), Err);
                let _ = sender.unbounded_send(Action::Notice(result));
            })
            .detach();
    }
}
