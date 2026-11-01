import { spawnSync } from "node:child_process";
import { dirname } from "node:path";
import type { Box, FixtureState, Ocr } from "./ocr.js";
import { rustOcrRefusalEvidence } from "./rust-ocr-refusals.js";
export async function phase4(suiteContext: {
  call: typeof import("./ocr.js").call;
  app: string;
  fixture: FixtureState;
  until: typeof import("./ocr.js").until;
  readState: typeof import("./ocr.js").readState;
  fixtureStatePath: typeof import("./ocr.js").fixtureStatePath;
  clicksBeforeMove: number;
  items: { key: string; text: string; rect: Box }[];
  summary: typeof import("./ocr.js").summary;
  check: typeof import("./ocr.js").check;
  centre: typeof import("./ocr.js").centre;
  ocr: Ocr;
  workerPid: number;
  root: typeof import("./ocr.js").root;
  status: typeof import("./ocr.js").status;
  checks: typeof import("./ocr.js").checks;
}) {
  const {
    call,
    app,
    until,
    readState,
    fixtureStatePath,
    clicksBeforeMove,
    items,
    summary,
    check,
    centre,
    ocr,
    workerPid,
    root,
    checks,
  } = suiteContext;

  // 9. cua binding: readText() returns screenshot pixels (the scaled size getScreenshot returns,
  // docs/features/perception-budget.md); click(textId) hits the drawn button.
  const js = await call("js", {
    code: `var ocrApp = await cua.getApp(${JSON.stringify(app)}); var read; for (let i = 0; i < 4 && !read; i++) { try { read = await ocrApp.readText({emit:false}); } catch (e) { if (i === 3 || !/observation_changed|observation_incomplete/.test(String(e))) throw e; await new Promise((r) => setTimeout(r, 400)); } } var line = read.lines.find((l) => l.text === "Reject Order"); await ocrApp.click(line.id); var shot = Buffer.from(await ocrApp.getScreenshot({emit:false})); nodeRepl.write(JSON.stringify({id: line.id, center: line.center, bounds: line.bounds, space: read.coordinateSpace, lines: read.lines.length, imageWidth: shot.readUInt32BE(16)}));`,
  });
  const jsText = js.result.content
    .filter((entry) => entry.type === "text")
    .map((entry) => (entry as { text: string }).text)
    .join("\n");
  const jsLine = JSON.parse(jsText.match(/\{"id".*\}/)?.[0] ?? "{}") as {
    center?: [number, number];
    space?: string;
    imageWidth?: number;
  };
  suiteContext.fixture = await until(
    () => readState(fixtureStatePath),
    (value) => value.clicks.length > clicksBeforeMove,
  );
  const cuaHit =
    suiteContext.fixture.clicks[suiteContext.fixture.clicks.length - 1];
  const rejectRect = items.find((entry) => entry.key === "reject")?.rect;
  const movedReject = rejectRect
    ? { ...rejectRect, x: rejectRect.x + 30, y: rejectRect.y + 24 }
    : undefined;
  const scale = (jsLine.imageWidth ?? 0) / suiteContext.fixture.window.width;
  const cuaExpected =
    jsLine.center && scale > 0
      ? {
          x: suiteContext.fixture.window.x + jsLine.center[0] / scale,
          y: suiteContext.fixture.window.y + jsLine.center[1] / scale,
        }
      : undefined;
  summary.cuaClick = {
    line: jsLine,
    received: cuaHit,
    expected: cuaExpected,
    rejectButton: movedReject,
  };
  check(
    "cua readText uses screenshot pixels",
    jsLine.space === "screenshot-pixels",
    jsLine,
  );
  check(
    "cua click(textId) hit the drawn Reject button at its OCR centre",
    cuaHit.target === "reject" &&
      Boolean(cuaExpected) &&
      Math.hypot(
        cuaHit.x - (cuaExpected?.x ?? 0),
        cuaHit.y - (cuaExpected?.y ?? 0),
      ) <= 1.5,
    summary.cuaClick,
  );
  const unknown = await call(
    "js",
    { code: `await ocrApp.click("tdeadbeef");` },
    true,
  );
  check(
    "cua refuses an unknown text id",
    JSON.stringify(unknown.result.content).includes("Unknown text id"),
  );

  // 10. Which display the fixture used: it opens on a screen without the pointer, so with two
  // displays this may be a non-primary origin and a different scale. Windows are never moved
  // across displays (that could land on a Space the user is using).
  const windowCentre = centre(suiteContext.fixture.window);
  const used = suiteContext.fixture.screens.find(
    (screen) =>
      windowCentre.x >= screen.frame.x &&
      windowCentre.x < screen.frame.x + screen.frame.width &&
      windowCentre.y >= screen.frame.y &&
      windowCentre.y < screen.frame.y + screen.frame.height,
  );
  summary.display = {
    screens: suiteContext.fixture.screens.length,
    used,
    window: suiteContext.fixture.window,
    captureScale: ocr.capture.scale,
  };
  check(
    "capture scale matches the fixture's display",
    Boolean(used) && Math.abs(ocr.capture.scale - (used?.scale ?? 0)) < 0.01,
    summary.display,
  );

  // 11. No internet sockets on the worker after recognition (Vision runs on device).
  const lsof = spawnSync("lsof", ["-nP", "-a", "-i", "-p", String(workerPid)], {
    encoding: "utf8",
  });
  summary.network = {
    workerPid,
    internetSockets: lsof.stdout.trim().split("\n").filter(Boolean).slice(1),
    lsofStatus: lsof.status,
  };
  check(
    "worker holds no internet sockets",
    lsof.stdout.trim() === "",
    summary.network,
  );

  // Real Rust denial execution preserves the early pixel-permission guard without changing TCC.
  const refusal = await rustOcrRefusalEvidence(root, dirname(fixtureStatePath));
  summary.nativeRefusalEvidence = refusal;
  check(
    "Rust pixel preflight refuses OCR/marks before AX or target resolution",
    refusal.simulatedDenial && refusal.captures === 0,
    refusal,
  );
  check(
    "OCR uses shared Rust secure-field and confirmation pipeline",
    refusal.guardAudit,
    refusal,
  );

  suiteContext.status = checks.every((entry) => entry.passed)
    ? "passed"
    : "failed";
}
