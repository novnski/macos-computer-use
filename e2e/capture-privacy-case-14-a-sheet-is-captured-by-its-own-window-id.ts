// An attached sheet is its own WindowServer window but not one of the app's AX windows; blockers
// name it by that window ID. Failure modes this case catches (written before the implementation):
// 1. macos_screenshot {app, windowId: <sheet>} answers window_not_found (the reported defect).
// 2. The sheet is captured but its secure field is not filled (the scan rooted elsewhere).
// 3. The parent window's pixels or bounds come back for the sheet's ID (wrong pairing).
// 4. The result does not report one region from a complete scan.
// 5. A zoom into the sheet capture shows the field instead of the fill.

import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import type { Box, Json } from "./capture-privacy.js";
import { launchInBackground } from "./focus-guard.js";
import { signForTests } from "./sign.js";

export async function scenario14(suiteContext: {
  call: typeof import("./capture-privacy.js").call;
  check: typeof import("./capture-privacy.js").check;
  sleep: typeof import("./capture-privacy.js").sleep;
  saveImage: typeof import("./capture-privacy.js").saveImage;
  probe: typeof import("./capture-privacy.js").probe;
  inset: typeof import("./capture-privacy.js").inset;
  toPixels: typeof import("./capture-privacy.js").toPixels;
  fraction: typeof import("./capture-privacy.js").fraction;
  near: typeof import("./capture-privacy.js").near;
  records: typeof import("./capture-privacy.js").records;
  fixturePrefix: string;
  fixtureDir: string;
  binary: string;
  dir: string;
}) {
  const { call, check, sleep, saveImage, probe, inset, toPixels, fraction } =
    suiteContext;
  const { near, records } = suiteContext;
  const id = `${suiteContext.fixturePrefix}.capture-sheet`;
  const app = resolve(suiteContext.fixtureDir, "Capture Sheet.app");
  await mkdir(resolve(app, "Contents/MacOS"), { recursive: true });
  await writeFile(
    resolve(app, "Contents/Info.plist"),
    `<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>${id}</string><key>CFBundleName</key><string>Capture Sheet</string><key>CFBundleExecutable</key><string>capture-privacy-fixture</string><key>CFBundlePackageType</key><string>APPL</string><key>NSHighResolutionCapable</key><true/></dict></plist>`,
  );
  execFileSync("cp", [
    suiteContext.binary,
    resolve(app, "Contents/MacOS/capture-privacy-fixture"),
  ]);
  signForTests(app);
  const statePath = resolve(suiteContext.dir, "fixture-sheet.json");
  await rm(statePath, { force: true });
  type SheetState = {
    pid: number;
    windowNumber: number;
    sheet: { windowNumber?: number; frame?: Box; secret?: Box; plain?: Box };
  };
  const state = async () =>
    JSON.parse(await readFile(statePath, "utf8")) as SheetState;
  const fixture = await launchInBackground(
    app,
    [statePath, "--sheet"],
    async () => (existsSync(statePath) ? (await state()).pid : undefined),
  );
  try {
    let current = await state();
    for (let i = 0; i < 40 && !current.sheet.windowNumber; i++) {
      await sleep(100);
      current = await state();
    }
    const sheet = current.sheet;
    check(
      "the sheet fixture reports its own window, distinct from its parent",
      !!sheet.windowNumber &&
        sheet.windowNumber !== current.windowNumber &&
        !!sheet.frame &&
        !!sheet.secret &&
        !!sheet.plain,
      current,
    );
    if (!sheet.windowNumber || !sheet.frame || !sheet.secret || !sheet.plain)
      return;
    // The sheet's animation must settle before its geometry is stable for both scans.
    await sleep(600);
    const shot = await call("macos_screenshot", {
      app: id,
      windowId: sheet.windowNumber,
    });
    const meta = shot.meta as Json;
    records.sheetScreenshot = { ...meta, error: shot.error, sheet };
    check(
      "a sheet is captured by the window ID blockers name",
      shot.ok && shot.images.length === 1,
      shot.error,
    );
    check(
      "the sheet capture is the sheet's window and bounds, not its parent's",
      meta.windowId === sheet.windowNumber &&
        near(meta.bounds?.x, sheet.frame.x, 2) &&
        near(meta.bounds?.y, sheet.frame.y, 2) &&
        near(meta.bounds?.width, sheet.frame.width, 2) &&
        near(meta.bounds?.height, sheet.frame.height, 2),
      { bounds: meta.bounds, windowId: meta.windowId, sheet },
    );
    check(
      "the sheet's secure field is one region from a complete scan",
      meta.redactions === 1 &&
        meta.redaction?.complete === true &&
        meta.redaction?.source === "scan",
      { redactions: meta.redactions, redaction: meta.redaction },
    );
    if (!shot.images[0]) return;
    const path = await saveImage("sheet", shot.images[0]);
    const origin = { x: meta.bounds.x, y: meta.bounds.y };
    const pixels = await probe(path, [
      {
        name: "secret",
        ...inset(toPixels(sheet.secret, origin, meta.pixelsPerPoint), 3),
      },
      {
        name: "plain",
        ...inset(toPixels(sheet.plain, origin, meta.pixelsPerPoint), 3),
      },
    ]);
    check(
      "the sheet's secure field pixels are the fill colour",
      fraction(pixels.regions[0], "fill") > 0.98,
      pixels.regions[0],
    );
    check(
      "the sheet's plain field still shows its text",
      fraction(pixels.regions[1], "fill") < 0.2 &&
        (pixels.regions[1]?.max[0] ?? 0) - (pixels.regions[1]?.min[0] ?? 0) >
          80,
      pixels.regions[1],
    );
    const zoom = await call("macos_zoom", { region: inset(sheet.secret, -6) });
    check(
      "a zoom into the sheet capture reports and fills the field",
      zoom.ok && zoom.meta.redactions === 1,
      zoom.error ?? zoom.meta.redactions,
    );
    if (zoom.images[0]) {
      const zoomPath = await saveImage("sheet-zoom", zoom.images[0]);
      const zoomed = await probe(zoomPath, [
        {
          name: "inner",
          ...inset(
            toPixels(sheet.secret, zoom.meta.region, zoom.meta.pixelsPerPoint),
            4,
          ),
        },
      ]);
      check(
        "zoomed sheet pixels are the fill, never the field",
        fraction(zoomed.regions[0], "fill") > 0.98,
        zoomed.regions[0],
      );
    }
  } finally {
    fixture.kill();
    await fixture.exited;
  }
}
