import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { launchInBackground } from "./focus-guard.js";
import { runMarksContourPanels } from "./marks-contour-panels.js";
import {
  physicalMarksArgs,
  planPhysicalMarksPlacement,
  requirePhysicalMarksPlacement,
} from "./marks-physical-placement.js";
import {
  assertBehindUser,
  type Box,
  boardApp,
  boardStatePath,
  call,
  centre,
  check,
  clickCount,
  command,
  dir,
  inside,
  launched,
  type Observation,
  observeMarks,
  placed,
  readBoard,
  readWindowOrder,
  refused,
  summary,
  tokens,
  until,
} from "./marks-runtime.js";

export async function runCanvas() {
  // ---- A. Canvas board: AX quality, plain screenshot ------------------------------------------
  const placement = planPhysicalMarksPlacement(
    readWindowOrder(),
    { width: 860, height: 572 },
    50,
  );
  launched.push(
    await launchInBackground(
      boardApp,
      [boardStatePath, ...physicalMarksArgs(placement)],
      async () => (await readBoard()).pid || undefined,
    ),
  );
  const board = await until(readBoard, (value) => value.controls?.length > 20);
  assert.ok(board, "board fixture state");
  await placed(boardStatePath, "board");
  assert.ok(
    await until(
      async () => readWindowOrder(),
      (value) =>
        value.windows.some(
          (window) => window.id === board.windowId && window.alpha > 0.99,
        ),
      3000,
    ),
    "WindowServer confirms the native board is visible",
  );
  const order = assertBehindUser("board launched", [board.pid]);
  const window = requirePhysicalMarksPlacement(
    order,
    placement,
    board.pid,
    true,
  );
  assert.equal(
    window.id,
    board.windowId,
    "fixture state and WindowServer name the same window",
  );
  summary.boardPhysicalPlacement = { placement, window };
  const app = String(board.pid);
  await Bun.sleep(300);
  const plain = await call("macos_observe", { app });
  const plainObservation = plain.data as unknown as Observation;
  const quality = plainObservation.axQuality;
  check(
    "canvas: axQuality empty with route marks",
    quality?.level === "empty" && quality.route === "marks",
    quality,
  );
  check(
    "canvas: drawn controls are not in the AX tree",
    !(plainObservation.elements ?? []).some((element) =>
      ["Approve", "Overview", "Export PDF"].some((needle) =>
        `${element.title} ${element.value} ${element.description}`.includes(
          needle,
        ),
      ),
    ),
    { elements: plainObservation.elements?.length },
  );
  check(
    "canvas: text form names the AX quality and route",
    plain.text.includes("axQuality empty → marks"),
    plain.text.split("\n").find((line) => line.startsWith("axQuality")),
  );
  summary.boardWindows = plainObservation.windows;
  assert.ok(
    plainObservation.windows.some(
      (window) => window.windowId === board.windowId,
    ),
    "the placed board window must be observable before capture",
  );
  const screenshot = await call("macos_screenshot", {
    app,
    windowId: board.windowId,
  });
  summary.plainScreenshot = { bytes: screenshot.bytes };

  // ---- B. Marks capture: accuracy, false marks, payload --------------------------------------
  const first = await observeMarks(app);
  const marks = first.observation.marks;
  assert.ok(marks, "marks in the observation");
  await writeFile(
    resolve(dir, "marks-board.png"),
    Buffer.from(first.image?.data ?? "", "base64"),
  );
  await writeFile(resolve(dir, "marks-board.txt"), first.text);
  check(
    "marks: annotated image returned with metadata",
    first.image !== undefined &&
      first.observation.screenshot?.annotated === true &&
      first.observation.screenshot?.pixelWidth === marks.capture.imageWidth,
    first.observation.screenshot && {
      ...first.observation.screenshot,
      data: undefined,
    },
  );
  check(
    "marks: list in text form with ids",
    first.text.includes("[m1]") && first.text.includes("macos_click markId"),
  );
  check(
    "marks: ids numbered m1..mN in reading order",
    marks.items.every((mark, index) => mark.id === `m${index + 1}`),
  );
  const fresh = await readBoard();
  const contentTop = fresh.window.y + fresh.window.height - 540;
  const boardArea = {
    x: fresh.window.x,
    y: contentTop,
    width: fresh.window.width,
    height: 540,
  };
  const detection = fresh.controls.map((control) => {
    const hits = marks.items.filter((mark) =>
      inside(control.rect, centre(mark.bounds)),
    );
    return {
      key: control.key,
      kind: control.kind,
      marked: hits.length === 1,
      marks: hits.map((mark) => `${mark.id}:${mark.kind}:${mark.label ?? ""}`),
    };
  });
  const falseMarks = marks.items.filter((mark) => {
    const point = centre(mark.bounds);
    if (!inside(boardArea, point, 0)) return false;
    if (fresh.controls.some((control) => inside(control.rect, point)))
      return false;
    if (fresh.labels.some((label) => inside(label.rect, point, 3)))
      return false;
    return !inside(fresh.content, point, 0);
  });
  const marked = detection.filter((item) => item.marked).length;
  summary.detection = {
    controls: fresh.controls.length,
    marked,
    accuracy: Math.round((marked / fresh.controls.length) * 1000) / 1000,
    falseMarks: falseMarks.map((mark) => mark),
    textLevel: marks.textLevel,
    textLevelReason: marks.textLevelReason,
    sources: marks.sources,
    count: marks.count,
    timings: marks.timings,
    perControl: detection,
  };
  check("marks: no false marks on the canvas", falseMarks.length === 0, {
    falseMarks,
  });
  check(
    "marks: at least 90 % of drawn controls marked exactly once",
    marked / fresh.controls.length >= 0.9,
    detection.filter((item) => !item.marked),
  );
  for (const key of [
    "tool-open",
    "tool-undo",
    "tool-save",
    "search",
    "radio-large",
    "link-forgot",
  ]) {
    const result = detection.find((item) => item.key === key);
    check(
      `marks: ${key} has exactly one mark`,
      result?.marked === true,
      result,
    );
  }
  check(
    "marks: axQuality route refined by marks",
    first.observation.axQuality?.route === "marks" &&
      (first.observation.axQuality?.marksWhereAXIsBlind ?? 0) >= 3,
    first.observation.axQuality,
  );
  // Payload against a plain screenshot of the same window.
  const marksJson = Buffer.byteLength(JSON.stringify(marks.items));
  summary.payload = {
    plainScreenshot: {
      imageBytes: screenshot.bytes.image,
      textBytes: screenshot.bytes.text,
      estimatedTokens:
        Math.round(screenshot.bytes.text / 4) +
        Math.round(
          ((screenshot.data.pixelWidth as number) *
            (screenshot.data.pixelHeight as number)) /
            750,
        ),
    },
    plainObserve: { textBytes: plain.bytes.text },
    marks: {
      imageBytes: first.bytes.image,
      textBytes: first.bytes.text,
      markListJsonBytes: marksJson,
      structuredBytes: first.bytes.structured,
      marks: marks.count,
      textBytesPerMark: Math.round(
        (first.text
          .split("\n")
          .filter((line) => /^\[m\d+\]/.test(line))
          .join("\n").length || 0) / Math.max(1, marks.count),
      ),
      estimatedTokens: tokens(first.bytes, marks.capture),
      imagePixels: `${marks.capture.imageWidth}x${marks.capture.imageHeight}`,
      elapsedMs: first.elapsedMs,
    },
  };
  // Second warm capture for timings (the first may include model warm-up).
  const warm = await observeMarks(app, { marks: { annotate: false } });
  check(
    "marks: annotate false returns the list without an image",
    warm.image === undefined &&
      warm.observation.screenshot === undefined &&
      (warm.observation.marks?.count ?? 0) > 0,
  );
  summary.warmTimings = {
    elapsedMs: warm.elapsedMs,
    timings: warm.observation.marks?.timings,
    textLevel: warm.observation.marks?.textLevel,
    textBytes: warm.bytes.text,
  };

  // ---- C. Every marked control is clickable through its mark ---------------------------------
  const clickResults: Record<string, unknown>[] = [];
  let clickable = 0;
  for (const [index, control] of fresh.controls.entries()) {
    let outcome: Record<string, unknown> = { key: control.key, ok: false };
    const capture = await observeMarks(app, { marks: { annotate: false } });
    const candidates = (capture.observation.marks?.items ?? []).filter((item) =>
      inside(control.rect, centre(item.bounds)),
    );
    if (candidates.length !== 1) {
      outcome = {
        key: control.key,
        ok: false,
        reason: "expected one mark",
        candidates: candidates.map((mark) => mark.id),
      };
    } else {
      const mark = candidates[0];
      const before = await clickCount();
      // Dispatch once. An absent effect receipt is uncertain and must not replay input.
      const markId = index === 0 ? Number(mark.id.slice(1)) : mark.id;
      await call("macos_click", {
        observationId: capture.observation.observationId,
        markId,
        summary: `click mark ${mark.id}`,
      });
      const after = await until(
        readBoard,
        (value) => value.clicks.length > before,
        3000,
      );
      const target = after?.clicks.at(-1)?.target;
      outcome = {
        key: control.key,
        mark: mark.id,
        markId,
        hit: target,
        ok: target === control.key,
        active: after?.clicks.at(-1)?.active,
      };
    }
    if (outcome.ok === true) clickable++;
    clickResults.push(outcome);
  }
  summary.clicks = {
    controls: fresh.controls.length,
    clickable,
    accuracy: Math.round((clickable / fresh.controls.length) * 1000) / 1000,
    perControl: clickResults,
  };
  check(
    "marks: at least 90 % of drawn controls clicked through their mark",
    clickable / fresh.controls.length >= 0.9,
    clickResults.filter((item) => item.ok !== true),
  );
  check(
    "marks: background clicks never activated the fixture",
    clickResults.every((item) => item.active !== true),
  );
  const accuracy = Math.min(
    marked / fresh.controls.length,
    clickable / fresh.controls.length,
  );
  summary.markAccuracy = {
    definition:
      "drawn controls with exactly one mark whose centre is inside the control AND whose mark click the fixture registered on that control",
    value:
      Math.round(
        (fresh.controls.filter(
          (control) =>
            detection.find((item) => item.key === control.key)?.marked &&
            clickResults.find((item) => item.key === control.key)?.ok === true,
        ).length /
          fresh.controls.length) *
          1000,
      ) / 1000,
    lowerBound: Math.round(accuracy * 1000) / 1000,
  };

  // ---- D. Refusals send nothing ---------------------------------------------------------------
  const before = await clickCount();
  await refused(
    "refuse: markId on an observation without marks",
    "macos_click",
    {
      observationId: (await call("macos_observe", { app })).data.observationId,
      markId: "m1",
    },
    "mark_target_unavailable",
  );
  let capture = await observeMarks(app, { marks: { annotate: false } });
  await refused(
    "refuse: unknown mark id",
    "macos_click",
    { observationId: capture.observation.observationId, markId: "m999" },
    "unknown_mark",
  );
  capture = await observeMarks(app, { marks: { annotate: false } });
  const someMark = capture.observation.marks?.items.find(
    (item) => item.elementId === undefined,
  );
  assert.ok(someMark, "a pixel mark");
  await refused(
    "refuse: markId together with x/y",
    "macos_click",
    {
      observationId: capture.observation.observationId,
      markId: someMark.id,
      x: centre(someMark.bounds).x,
      y: centre(someMark.bounds).y,
    },
    "invalid_input",
  );
  check("refusals sent no clicks", (await clickCount()) === before, {
    before,
    after: await clickCount(),
  });
  // A consumed observation: one click goes through, the second is refused.
  capture = await observeMarks(app, { marks: { annotate: false } });
  const approve = (await readBoard()).controls.find(
    (control) => control.key === "button-approve",
  );
  const approveMark = capture.observation.marks?.items.find(
    (item) => approve && inside(approve.rect, centre(item.bounds)),
  );
  assert.ok(approveMark, "Approve mark");
  await call("macos_click", {
    observationId: capture.observation.observationId,
    markId: approveMark.id,
  });
  await until(readBoard, (value) => value.clicks.length > before, 3000);
  const afterOne = await clickCount();
  await refused(
    "refuse: a consumed marks observation",
    "macos_click",
    {
      observationId: capture.observation.observationId,
      markId: approveMark.id,
    },
    "stale_observation",
  );
  // A batch click step takes markId from its authorizing marks observation.
  capture = await observeMarks(app, { marks: { annotate: false } });
  const exportControl = (await readBoard()).controls.find(
    (control) => control.key === "button-export",
  );
  const exportMark = capture.observation.marks?.items.find(
    (item) => exportControl && inside(exportControl.rect, centre(item.bounds)),
  );
  const batchBefore = await clickCount();
  const batch = await call("macos_batch", {
    app,
    observationId: capture.observation.observationId,
    steps: [{ type: "click", markId: exportMark?.id ?? "m1", settleMs: 0 }],
  });
  const batchHit = await until(
    readBoard,
    (value) => value.clicks.length > batchBefore,
    3000,
  );
  check(
    "batch: a click step accepts markId",
    batchHit?.clicks.at(-1)?.target === "button-export" &&
      batch.text.includes('"ok":true'),
    { hit: batchHit?.clicks.at(-1), text: batch.text.slice(0, 300) },
  );
  const afterBatch = await clickCount();
  // The window moved after the capture.
  capture = await observeMarks(app, { marks: { annotate: false } });
  const original = (await readBoard()).window;
  const requested = { ...original, x: original.x + 30, y: original.y + 20 };
  await command(boardStatePath, `move ${requested.x} ${requested.y}`);
  const moved = await until(
    async () =>
      readWindowOrder().windows.find((window) => window.id === board.windowId),
    (window) =>
      !!window &&
      Math.abs(window.bounds.x - original.x) > 10 &&
      Math.abs(window.bounds.y - original.y) > 10,
    3000,
  );
  summary.windowMove = {
    original,
    requested,
    observed: moved,
  };
  assert.ok(
    moved,
    "WindowServer confirms the fixture moved before testing stale marks",
  );
  requirePhysicalMarksPlacement(
    assertBehindUser("board moved for stale mark", [board.pid]),
    { ...placement, frame: requested },
    board.pid,
    true,
  );
  await refused(
    "refuse: window moved since the marks capture",
    "macos_click",
    {
      observationId: capture.observation.observationId,
      markId: approveMark.id,
    },
    "mark_target_stale",
  );
  await command(boardStatePath, `move ${original.x} ${original.y}`);
  assert.ok(
    await until(
      async () =>
        readWindowOrder().windows.find(
          (window) => window.id === board.windowId,
        ),
      (window) =>
        !!window &&
        Math.abs(window.bounds.x - original.x) < 1 &&
        Math.abs(window.bounds.y - original.y) < 1,
      3000,
    ),
    "WindowServer confirms the fixture returned to its original frame",
  );
  check(
    "refusals after a click sent nothing",
    (await clickCount()) === afterBatch && afterBatch === afterOne + 1,
  );

  // ---- E. Image options and zoom --------------------------------------------------------------
  const small = await observeMarks(app, { image: { maxLongEdge: 800 } });
  const shot = small.observation.screenshot as Record<string, number>;
  check(
    "marks: image options apply to the annotated image",
    Math.max(shot.pixelWidth, shot.pixelHeight) <= 800 &&
      small.observation.marks?.capture.imageWidth === shot.pixelWidth,
    { pixelWidth: shot.pixelWidth, pixelHeight: shot.pixelHeight },
  );
  await writeFile(
    resolve(dir, "marks-board-800.png"),
    Buffer.from(small.image?.data ?? "", "base64"),
  );
  const zoom = await call("macos_zoom", {
    region: {
      x: approve?.rect.x ?? 0,
      y: (approve?.rect.y ?? 0) - 24,
      width: 160,
      height: 70,
    },
  });
  await writeFile(
    resolve(dir, "zoom-after-marks.png"),
    Buffer.from(zoom.image?.data ?? "", "base64"),
  );
  const sourceCapture = small.observation.screenshot as {
    sourcePixelWidth: number;
    bounds: Box;
  };
  const sourceScale =
    sourceCapture.sourcePixelWidth / sourceCapture.bounds.width;
  check(
    "zoom: reads the marks capture at full density (clean pixels; see zoom-after-marks.png)",
    zoom.image !== undefined &&
      Math.abs((zoom.data.pixelsPerPoint as number) - sourceScale) < 0.05,
    { pixelsPerPoint: zoom.data.pixelsPerPoint, sourceScale },
  );

  // ---- F. cua getMarks() + click("m<n>") ------------------------------------------------------
  const reject = (await readBoard()).controls.find(
    (control) => control.key === "button-reject",
  );
  assert.ok(reject);
  // This checks badge-ID dispatch independently of the accuracy/label gate above. In a VM
  // Vision may fall back to fast recognition and misspell Reject; use the rendered control's
  // known screenshot rectangle, just as a caller can choose its numbered visual badge.
  const sx = marks.capture.imageWidth / marks.capture.bounds.width;
  const sy = marks.capture.imageHeight / marks.capture.bounds.height;
  const rejectImage = {
    x: (reject.rect.x - marks.capture.bounds.x) * sx,
    y: (reject.rect.y - marks.capture.bounds.y) * sy,
    width: reject.rect.width * sx,
    height: reject.rect.height * sy,
  };
  const cuaBefore = await clickCount();
  const js = await call("js", {
    code: `const app = await cua.getApp(${JSON.stringify(app)}); const found = await app.getMarks({emit: false}); const rect = ${JSON.stringify(rejectImage)}; const candidates = found.marks.filter((m) => m.center[0] >= rect.x && m.center[0] <= rect.x+rect.width && m.center[1] >= rect.y && m.center[1] <= rect.y+rect.height); if(candidates.length !== 1) throw new Error("Expected exactly one badge over Reject, got "+candidates.length); const mark = candidates[0]; await app.click(mark.id); nodeRepl.write(JSON.stringify({count: found.marks.length, id: mark.id, label:mark.label, bounds: mark.bounds, space: found.coordinateSpace, quality: found.axQuality?.level}));`,
  });
  const cuaAfter = await until(
    readBoard,
    (value) => value.clicks.length > cuaBefore,
    3000,
  );
  const jsOutput = js.text.match(/\{"count".*\}/)?.[0];
  check(
    "cua: getMarks() and click(markId) hit the drawn Reject button",
    cuaAfter?.clicks.at(-1)?.target === "button-reject",
    { output: jsOutput, hit: cuaAfter?.clicks.at(-1), reject: reject?.rect },
  );
  assertBehindUser("after cua mark click, before any popup fixture", [
    board.pid,
  ]);

  await runMarksContourPanels(app);
  return { board, app, quality };
}
