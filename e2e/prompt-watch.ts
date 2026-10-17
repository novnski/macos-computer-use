// Proof that a suite showed the user nothing: no permission, security or Gatekeeper window from the
// system agents macOS uses for them, no setup or helper window from the worker, and the worker
// never in front. The agents come from ProtectedSystemUI in native/Blockers.swift (one list, read
// at run time).
//
// The watcher is a JavaScript for Automation script run by /usr/bin/osascript, an Apple platform
// binary. It compiles and executes no binary of its own: an earlier compiled helper (ad-hoc signed,
// with com.apple.provenance) made Gatekeeper show "could not verify … free of malware". It needs no
// permission either: window owners and layers come from CGWindowList without titles, and it sends
// no Apple Events.
import { readFile, rm, writeFile } from "node:fs/promises";
import { resolve } from "node:path";

export type WatchedWindow = {
  kind: "protected" | "watched";
  pid: number;
  bundleId: string;
  executable: string;
  owner: string;
  layer: number;
  /** kCGWindowSharingState: 0 none, 1 read-only (the AppKit default). */
  sharing: number;
  width: number;
  height: number;
  at: string;
};
export type PromptWatch = {
  stop(): Promise<{
    /** Windows of permission/security agents: any one of these reached the user's screen. */
    prompts: WatchedWindow[];
    /**
     * Windows of watched apps below the menu-bar layer and at least 300×200 points: the worker's
     * setup, Settings or Timeline window or its Settings helper panel. The agent cursor is also a
     * layer-0 window (ordered just above the target window) but about 100×55, and the window shadow
     * (ordered just below it, 80 points larger than the target) has sharing state none, so both are
     * listed with the other windows.
     */
    setupWindows: WatchedWindow[];
    /** Other new windows of watched apps (agent cursor, window shadow, menu-bar item), for the record. */
    otherWindows: WatchedWindow[];
    frontmost: { bundleId: string; at: string }[];
    started: boolean;
  }>;
};

// Setup is an 820-point-wide normal window; its Settings helper a 320×250 floating panel (layer 3).
// The window shadow is the worker's only large layer-0 window with sharing state none.
const setupLike = (row: WatchedWindow) =>
  row.layer < 20 && row.width >= 300 && row.height >= 200 && row.sharing !== 0;

/** Samples every 200 ms until the stop file appears; one JSON line per new relevant window. */
const script = `
ObjC.import("AppKit");
ObjC.import("CoreGraphics");
function run(argv) {
  const lists = JSON.parse(argv[0]);
  const bundles = new Set(lists.bundles);
  const executables = new Set(lists.executables);
  const watched = new Set(argv[1] ? argv[1].split(",") : []);
  const stopFile = argv[2];
  const out = $.NSFileHandle.fileHandleWithStandardOutput;
  const emit = (row) => {
    row.at = new Date().toISOString();
    out.writeData($(JSON.stringify(row) + "\\n").dataUsingEncoding($.NSUTF8StringEncoding));
  };
  // kCGWindowListOptionOnScreenOnly = 1, kCGNullWindowID = 0
  const windows = () => ObjC.deepUnwrap(ObjC.castRefToObject($.CGWindowListCopyWindowInfo(1, 0))) || [];
  const seen = new Set(windows().map((w) => w.kCGWindowNumber));
  emit({ event: "started", windows: seen.size, protectedBundles: bundles.size, watched: Array.from(watched) });
  const files = $.NSFileManager.defaultManager;
  let lastFront = "";
  while (!files.fileExistsAtPath(stopFile)) {
    $.NSRunLoop.currentRunLoop.runUntilDate($.NSDate.dateWithTimeIntervalSinceNow(0.2));
    for (const w of windows()) {
      if (seen.has(w.kCGWindowNumber)) continue;
      seen.add(w.kCGWindowNumber);
      const pid = w.kCGWindowOwnerPID;
      const owner = w.kCGWindowOwnerName || "";
      const app = $.NSRunningApplication.runningApplicationWithProcessIdentifier(pid);
      const bundle = app.isNil() || app.bundleIdentifier.isNil() ? "" : ObjC.unwrap(app.bundleIdentifier);
      const executable = app.isNil() || app.executableURL.isNil() ? owner : ObjC.unwrap(app.executableURL.lastPathComponent);
      const kind = bundles.has(bundle) || executables.has(executable) || executables.has(owner) ? "protected" : watched.has(bundle) ? "watched" : null;
      if (!kind) continue;
      const bounds = w.kCGWindowBounds || {};
      emit({ event: "window", kind, pid, bundleId: bundle, executable, owner, layer: w.kCGWindowLayer || 0, sharing: w.kCGWindowSharingState === undefined ? 1 : w.kCGWindowSharingState, width: bounds.Width || 0, height: bounds.Height || 0 });
    }
    const frontApp = $.NSWorkspace.sharedWorkspace.frontmostApplication;
    const front = frontApp.isNil() || frontApp.bundleIdentifier.isNil() ? "" : ObjC.unwrap(frontApp.bundleIdentifier);
    if (front !== lastFront) {
      lastFront = front;
      if (watched.has(front)) emit({ event: "frontmost", bundleId: front });
    }
  }
  emit({ event: "stopped" });
}
`;

export async function startPromptWatch(
  root: string,
  watched: string[],
): Promise<PromptWatch> {
  const blockers = await readFile(
    resolve(root, "native/Blockers.swift"),
    "utf8",
  );
  const section = blockers.slice(
    blockers.indexOf("enum ProtectedSystemUI"),
    blockers.indexOf("static let systemSettings"),
  );
  const bundles = [...section.matchAll(/"([\w.-]+)": "system_\w+"/g)].map(
    (match) => match[1],
  );
  const executables = [
    ...section.matchAll(/"(\w+)": "com\.apple\.[\w.-]+"/g),
  ].map((match) => match[1]);
  if (bundles.length < 5 || executables.length < 5)
    throw new Error(
      "Could not read ProtectedSystemUI from native/Blockers.swift",
    );
  const file = resolve(root, `build/prompt-watch-${process.pid}.js`);
  const stopFile = `${file}.stop`;
  await writeFile(file, script);
  await rm(stopFile, { force: true });
  const child = Bun.spawn(
    [
      "/usr/bin/osascript",
      "-l",
      "JavaScript",
      file,
      JSON.stringify({ bundles, executables }),
      watched.join(","),
      stopFile,
    ],
    { stdin: "ignore", stdout: "pipe", stderr: "pipe" },
  );
  const output = new Response(child.stdout).text();
  const errors = new Response(child.stderr).text();
  return {
    async stop() {
      // Let a window that is just appearing be sampled before stopping.
      await Bun.sleep(600);
      await writeFile(stopFile, "");
      const exited = await Promise.race([
        child.exited.then(() => true),
        Bun.sleep(5000).then(() => false),
      ]);
      if (!exited) child.kill();
      await rm(file, { force: true });
      await rm(stopFile, { force: true });
      const rows = (await output)
        .split("\n")
        .filter(Boolean)
        .map(
          (line) =>
            JSON.parse(line) as WatchedWindow & {
              event: string;
              bundleId: string;
              at: string;
            },
        );
      const stderr = (await errors).trim();
      if (stderr) console.error(`prompt watch: ${stderr}`);
      const windows = rows.filter((row) => row.event === "window");
      return {
        started: rows.some((row) => row.event === "started"),
        prompts: windows.filter((row) => row.kind === "protected"),
        setupWindows: windows.filter(
          (row) => row.kind === "watched" && setupLike(row),
        ),
        otherWindows: windows.filter(
          (row) => row.kind === "watched" && !setupLike(row),
        ),
        frontmost: rows
          .filter((row) => row.event === "frontmost")
          .map(({ bundleId, at }) => ({ bundleId, at })),
      };
    },
  };
}
