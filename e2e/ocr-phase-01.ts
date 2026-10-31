import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { launchInBackground } from "./focus-guard.js";
import type { TextRead } from "./ocr.js";
export async function phase1(suiteContext: {
  call: typeof import("./ocr.js").call;
  summary: typeof import("./ocr.js").summary;
  workerApp: typeof import("./ocr.js").workerApp;
  status: typeof import("./ocr.js").status;
  blockedReason: typeof import("./ocr.js").blockedReason;
  launched: typeof import("./ocr.js").launched;
  fixtureApp: typeof import("./ocr.js").fixtureApp;
  fixtureStatePath: typeof import("./ocr.js").fixtureStatePath;
  readState: typeof import("./ocr.js").readState;
  until: typeof import("./ocr.js").until;
  check: typeof import("./ocr.js").check;
  records: typeof import("./ocr.js").records;
  dir: typeof import("./ocr.js").dir;
  accuracy: typeof import("./ocr.js").accuracy;
  normalize: typeof import("./ocr.js").normalize;
}) {
  const {
    call,
    summary,
    workerApp,
    launched,
    fixtureApp,
    fixtureStatePath,
    readState,
    until,
    check,
    records,
    dir,
    accuracy,
    normalize,
  } = suiteContext;

  const permission = (await call("macos_permissions", {})).data;
  summary.permissions = {
    accessibility: permission.accessibility,
    screenRecording: permission.screenRecording,
    screenRecordingUsable: permission.screenRecordingUsable,
    screenCapture: permission.screenCapture,
    buildId: permission.buildId,
    bundlePath: permission.bundlePath,
    stagedWorker: workerApp,
  };
  if (
    permission.accessibility !== true ||
    permission.screenRecording !== true
  ) {
    suiteContext.status = "blocked";
    suiteContext.blockedReason =
      "The build worker lacks Accessibility or Screen Recording; OCR UI verification cannot run.";
    throw new Error(suiteContext.blockedReason);
  }
  const workerPid = permission.pid as number;

  launched.push(
    await launchInBackground(
      fixtureApp,
      [fixtureStatePath],
      async () => (await readState(fixtureStatePath)).pid || undefined,
    ),
  );
  const initial = await until(
    () => readState(fixtureStatePath),
    (value) => value.pid > 0 && (value.items?.length ?? 0) > 20,
  );
  const app = String(initial.pid);
  await Bun.sleep(300);
  const fixture = await readState(fixtureStatePath);
  const items = fixture.items ?? [];
  const item = (key: string) => {
    const found = items.find((entry) => entry.key === key);
    assert.ok(found, key);
    return found;
  };

  // 1. The fixture exposes none of its text through Accessibility.
  const ax = (await call("macos_observe", { app })).data as {
    elements: { title: string; value: string; description: string }[];
  };
  const axText = ax.elements
    .map(
      (element) => `${element.title} ${element.value} ${element.description}`,
    )
    .join(" ");
  check(
    "fixture text is not in the AX tree",
    ![
      "Quarterly",
      "Approve Order",
      "Lighthouse",
      "4471",
      "Ship the canvas",
    ].some((needle) => axText.includes(needle)),
    { elements: ax.elements.length },
  );

  // 2. Accurate read with words and document structure.
  // The first accurate read in a worker process may find Vision's model compile cold
  // (once per bundle id and macOS build); ocr_warming_up is the designed, retryable answer.
  const warmup: { elapsedMs: number; code?: string; modelState?: string }[] =
    [];
  let accurate: Awaited<ReturnType<typeof call>> | undefined;
  // Polled every second (the same 15 s cap as four 5 s waits): the model is usually warm sooner.
  for (let attempt = 0; attempt < 16 && !accurate; attempt++) {
    const outcome = await call("macos_read_text", {
      app,
      includeWords: true,
      structure: true,
    }).catch(async (error) => {
      const code = records.at(-1)?.output as { error?: { code: string } };
      if (code?.error?.code !== "ocr_warming_up") throw error;
      warmup.push({
        elapsedMs: records.at(-1)?.elapsedMs as number,
        code: "ocr_warming_up",
      });
      await Bun.sleep(1000);
      return undefined;
    });
    if (outcome)
      warmup.push({
        elapsedMs: outcome.elapsedMs,
        modelState: (outcome.data as unknown as TextRead).ocr.modelState,
      });
    accurate = outcome;
  }
  summary.firstAccurateRead = warmup;
  assert.ok(accurate, "accurate read after warm-up");
  const accurateRead = accurate.data as unknown as TextRead;
  const ocr = accurateRead.ocr;
  await writeFile(
    resolve(dir, "ocr-accurate.json"),
    JSON.stringify(ocr, null, 2),
  );
  check(
    "read_text returns no image content",
    accurate.result.content.every((entry) => entry.type === "text") &&
      accurateRead.screenshot === undefined,
  );
  check(
    "read_text omits AX elements by default",
    accurateRead.elements === undefined,
  );
  check(
    "coordinate space is screen points",
    ocr.coordinateSpace === "screen-points",
  );
  check(
    "capture geometry matches the fixture window",
    Math.abs(ocr.capture.bounds.x - fixture.window.x) < 1 &&
      Math.abs(ocr.capture.bounds.y - fixture.window.y) < 1 &&
      Math.abs(ocr.capture.bounds.width - fixture.window.width) < 1 &&
      Math.abs(ocr.capture.scale - fixture.windowScale) < 0.01,
    {
      capture: ocr.capture,
      window: fixture.window,
      scale: fixture.windowScale,
    },
  );
  const accurateRows = accuracy(ocr, items);
  summary.accurate = {
    found: accurateRows.filter((row) => row.found).length,
    exact: accurateRows.filter((row) => row.exact).length,
    total: accurateRows.length,
    lines: ocr.lineCount,
    rows: accurateRows,
  };
  // Where Vision cannot run accurate recognition at all (a macOS virtual machine), the worker
  // falls back to fast recognition and says so; accurate-only quality checks are then skipped.
  const fellBack = typeof ocr.levelFallback === "string";
  check(
    "accurate request reports accurate, or the fast fallback",
    fellBack ? ocr.level === "fast" : ocr.level === "accurate",
    { level: ocr.level, levelFallback: ocr.levelFallback },
  );
  if (fellBack)
    records.push({
      accurateUnavailable: ocr.levelFallback,
      skipped:
        ocr.structure?.engine === "rust_vision_layout"
          ? "accurate-only recognition quality checks; native layout remains positively checked"
          : "accurate recognition quality and document structure checks",
    });
  for (const row of accurateRows) {
    if (fellBack) {
      if (!row.found) records.push({ fastFallbackMissed: row });
      continue;
    }
    check(`accurate recognizes ${row.key}`, row.found, row);
    if (row.coordinateOk !== undefined)
      check(
        `accurate coordinates for ${row.key}`,
        row.coordinateOk,
        row.centreError,
      );
  }
  check(
    "secret drawn in a secure AX field is masked",
    ocr.maskedSecureFields >= 1 &&
      !ocr.lines.some((line) => line.text.includes("7731")),
    { masked: ocr.maskedSecureFields },
  );
  check("capture is not blank", ocr.blankCapture === false);
  const invoice = ocr.lines.find((line) =>
    normalize(line.text).startsWith("Invoice 4471"),
  );
  check(
    "word boxes are ordered and inside their line",
    Boolean(
      invoice?.words &&
        invoice.words.length === 4 &&
        invoice.words.every(
          (word, index, all) =>
            word.id === `${invoice.id}.${index}` &&
            word.bounds.x >= invoice.bounds.x - 2 &&
            word.bounds.x + word.bounds.width <=
              invoice.bounds.x + invoice.bounds.width + 2 &&
            (index === 0 || word.bounds.x > all[index - 1].bounds.x),
        ),
    ),
    invoice,
  );
  const ids = ocr.lines.map((line) => line.id);
  check("line ids are unique", new Set(ids).size === ids.length);

  // Document structure: RecognizeDocumentsRequest on macOS 26+.
  const major = Number(
    execFileSync("sw_vers", ["-productVersion"], { encoding: "utf8" }).split(
      ".",
    )[0],
  );
  const structure = ocr.structure as
    | {
        available: boolean;
        engine?: string;
        paragraphs?: { text: string; lineIds: string[] }[];
        lists?: { items: { text: string; lineIds: string[] }[] }[];
        tables?: {
          rowCount: number;
          columnCount: number;
          cells: { row: number; column: number; text: string }[];
        }[];
        title?: { text: string };
        error?: string;
      }
    | undefined;
  return {
    workerPid,
    initial,
    app,
    fixture,
    items,
    item,
    ocr,
    fellBack,
    major,
    structure,
  };
}
