import assert from "node:assert/strict";
import { launchInBackground } from "./focus-guard.js";
import type { Box, FixtureState, Ocr, TextRead } from "./ocr.js";
export async function phase3(suiteContext: {
  call: typeof import("./ocr.js").call;
  app: string;
  check: typeof import("./ocr.js").check;
  readState: typeof import("./ocr.js").readState;
  fixtureStatePath: typeof import("./ocr.js").fixtureStatePath;
  refused: typeof import("./ocr.js").refused;
  median: typeof import("./ocr.js").median;
  summary: typeof import("./ocr.js").summary;
  ocr: Ocr;
  item: (key: string) => { key: string; text: string; rect: Box };
  fixtureApp: typeof import("./ocr.js").fixtureApp;
  blockerStatePath: typeof import("./ocr.js").blockerStatePath;
  launched: typeof import("./ocr.js").launched;
  initial: FixtureState;
  normalize: typeof import("./ocr.js").normalize;
  fixture: FixtureState;
  until: typeof import("./ocr.js").until;
  centre: typeof import("./ocr.js").centre;
  command: typeof import("./ocr.js").command;
}) {
  const {
    call,
    app,
    check,
    readState,
    fixtureStatePath,
    refused,
    median,
    summary,
    ocr,
    item,
    fixtureApp,
    blockerStatePath,
    launched,
    initial,
    normalize,
    until,
    centre,
    command,
  } = suiteContext;

  // 5. macos_observe text:"ocr" returns AX elements and OCR lines from one capture.
  const observed = (
    await call("macos_observe", {
      app,
      text: "ocr",
      ocr: { level: "fast", maxLines: 5 },
    })
  ).data as unknown as TextRead;
  check(
    "macos_observe text:ocr pairs AX elements with bounded OCR",
    Array.isArray(observed.elements) &&
      observed.elements.length > 0 &&
      observed.ocr.lines.length <= 5 &&
      observed.ocr.truncated === true,
    {
      elements: observed.elements?.length,
      lines: observed.ocr.lines.length,
      truncated: observed.ocr.truncated,
    },
  );

  // 6. Wrong-source and conflicting targets refuse before any input.
  const before = (await readState(fixtureStatePath)).clicks.length;
  const plain = (await call("macos_observe", { app })).data as {
    observationId: string;
  };
  await refused(
    "AX-only observation has no text targets",
    "macos_click",
    { observationId: plain.observationId, textId: "t00000000" },
    "text_target_unavailable",
  );
  const fresh = (await call("macos_read_text", { app }))
    .data as unknown as TextRead;
  await refused(
    "unknown text id is refused",
    "macos_click",
    { observationId: fresh.observationId, textId: "tdeadbeef" },
    "unknown_text_target",
  );
  await refused(
    "textId with x/y is refused",
    "macos_click",
    {
      observationId: fresh.observationId,
      textId: fresh.ocr.lines[0].id,
      x: 1,
      y: 1,
    },
    "invalid_input",
  );
  check(
    "refused text targets sent no input",
    (await readState(fixtureStatePath)).clicks.length === before,
  );

  // Performance: repeated full-window reads (fixture on the primary display).
  const timing = async (args: Record<string, unknown>) => {
    const runs: { roundTripMs: number; native: Record<string, number> }[] = [];
    for (let index = 0; index < 3; index++) {
      const run = await call("macos_read_text", { app, ...args });
      runs.push({
        roundTripMs: run.elapsedMs,
        native: (run.data as unknown as TextRead).ocr.timings,
      });
    }
    return {
      runs,
      medianRoundTripMs: median(runs.map((run) => run.roundTripMs)),
      medianRecognizeMs: median(runs.map((run) => run.native.recognizeMs)),
      medianPairedCaptureMs: median(
        runs.map((run) => run.native.pairedCaptureMs),
      ),
      medianStructureMs: args.structure
        ? median(runs.map((run) => run.native.structureMs))
        : undefined,
    };
  };
  summary.performance = {
    windowPixels: `${ocr.capture.pixelWidth}x${ocr.capture.pixelHeight}`,
    accurate: await timing({}),
    fast: await timing({ level: "fast" }),
    accurateWithStructure: await timing({ structure: true }),
  };

  // 7. Background click on a drawn button located by OCR while another app (whatever the user
  // has in front; nothing here activates an app) is frontmost and a second fixture window,
  // launched in the background, covers the button on screen.
  const approveRect = item("approve").rect;
  const blockerApp = await launchInBackground(
    fixtureApp,
    [
      "--blocker",
      blockerStatePath,
      String(approveRect.x - 20),
      String(approveRect.y - 20),
      String(approveRect.width + 40),
      String(approveRect.height + 40),
    ],
    async () => (await readState(blockerStatePath)).pid || undefined,
  );
  launched.push(blockerApp);
  const blocker = { pid: blockerApp.pid };
  const front = (await call("macos_permissions", {})).data
    .frontmostPid as number;
  check(
    "another app is frontmost before the click",
    front !== initial.pid && front !== blocker.pid,
    { front, fixture: initial.pid, blocker: blocker.pid },
  );
  const occluded = (await call("macos_read_text", { app }))
    .data as unknown as TextRead;
  const approve = occluded.ocr.lines.find(
    (line) => normalize(line.text) === "Approve Order",
  );
  check(
    "OCR reads the occluded background window",
    Boolean(approve),
    occluded.ocr.lines.map((line) => line.text),
  );
  assert.ok(approve, "Approve Order line");
  const clickStarted = performance.now();
  await call("macos_click", {
    observationId: occluded.observationId,
    textId: approve.id,
  });
  suiteContext.fixture = await until(
    () => readState(fixtureStatePath),
    (value) => value.clicks.length > before,
  );
  const hit =
    suiteContext.fixture.clicks[suiteContext.fixture.clicks.length - 1];
  const expected = centre(approve.bounds);
  const after = (await call("macos_permissions", {})).data;
  const blockerAfter = await readState(blockerStatePath);
  summary.backgroundClick = {
    textId: approve.id,
    ocrCentre: expected,
    received: hit,
    drawnButton: approveRect,
    distance: Math.hypot(hit.x - expected.x, hit.y - expected.y),
    frontmostAfter: after.frontmostPid,
    blockerClicks: blockerAfter.clicks.length,
    roundTripMs: Math.round(performance.now() - clickStarted),
  };
  check(
    "fixture registered the hit on the drawn Approve button",
    hit.target === "approve",
    summary.backgroundClick,
  );
  check(
    "hit landed at the OCR centre (<= 1.5 pt)",
    Math.hypot(hit.x - expected.x, hit.y - expected.y) <= 1.5,
    summary.backgroundClick,
  );
  check(
    "click stayed in the background",
    after.frontmostPid !== initial.pid &&
      after.frontmostPid !== blocker.pid &&
      hit.active === false &&
      blockerAfter.clicks.length === 0,
    summary.backgroundClick,
  );
  await refused(
    "consumed OCR observation is refused",
    "macos_click",
    { observationId: occluded.observationId, textId: approve.id },
    "stale_observation",
  );
  check(
    "a consumed OCR observation cannot click again",
    (await readState(fixtureStatePath)).clicks.length ===
      suiteContext.fixture.clicks.length,
  );

  // 8. Window moved after the read: the text target is stale.
  const moving = (await call("macos_read_text", { app }))
    .data as unknown as TextRead;
  const reject = moving.ocr.lines.find(
    (line) => normalize(line.text) === "Reject Order",
  );
  assert.ok(reject, "Reject Order line");
  const clicksBeforeMove = (await readState(fixtureStatePath)).clicks.length;
  await command(
    fixtureStatePath,
    `move ${suiteContext.fixture.window.x + 30} ${suiteContext.fixture.window.y + 24}`,
  );
  await until(
    () => readState(fixtureStatePath),
    (value) =>
      Math.abs(value.window.x - suiteContext.fixture.window.x - 30) < 1,
  );
  await Bun.sleep(150);
  await refused(
    "text target after a window move is refused",
    "macos_click",
    { observationId: moving.observationId, textId: reject.id },
    "text_target_stale",
  );
  check(
    "moved window refuses the stale text target",
    (await readState(fixtureStatePath)).clicks.length === clicksBeforeMove,
  );
  return { clicksBeforeMove };
}
