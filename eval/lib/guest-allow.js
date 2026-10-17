// Guest-only permission dialog helper for MacArena episodes (see eval/runner.ts): answers Allow, OK
// or Always Allow in the processes that present permission prompts. Run with osascript -l JavaScript.
ObjC.import("CoreGraphics");
function run(argv) {
  const prompts = new Set(["UserNotificationCenter", "universalAccessAuthWarn", "CoreServicesUIAgent"]);
  const answers = ["Allow", "OK", "Always Allow"];
  const events = Application("System Events");
  const rounds = argv.length ? Number(argv[0]) : Infinity;
  for (let i = 0; i < rounds; i++) {
    const windows = ObjC.deepUnwrap(ObjC.castRefToObject($.CGWindowListCopyWindowInfo(1, 0))) || [];
    const owners = new Set(windows.filter((w) => prompts.has(w.kCGWindowOwnerName) && (w.kCGWindowLayer || 0) >= 0).map((w) => w.kCGWindowOwnerName));
    for (const owner of owners) {
      try {
        for (const win of events.processes.byName(owner).windows()) {
          for (const button of win.buttons()) {
            const name = button.name();
            if (answers.includes(name)) { button.click(); console.log(new Date().toISOString() + " clicked " + name + " in " + owner); }
          }
        }
      } catch (error) { console.log(new Date().toISOString() + " error " + error); }
    }
    delay(0.5);
  }
}
