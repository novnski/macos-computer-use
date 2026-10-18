// Repeat: bun run build && lockf -t 5400 -k ~/Library/Caches/macos-computer-use/e2e-suite.lock bun e2e/ocr.ts
// Real MCP server, signed staged worker (daemon), ScreenCaptureKit pixels and Vision OCR against a
// fixture whose text is drawn (no AX text). Background-only: fixtures start with open -g -n on a
// screen without the pointer, nothing is activated, and the user's focus is checked at the end.
// Writes artifacts/ocr-<timestamp>/result.json.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import {
  assertUserFocusKept,
  type BackgroundApp,
  frontmostApp,
  launchInBackground,
} from "./focus-guard.js";
import { socketPath } from "./socket-dir.js";
import { stageTestWorker } from "./test-worker.js";

const root = resolve(import.meta.dir, "..");
const stamp = new Date().toISOString().replace(/[:.]/g, "-");
const dir = resolve(root, `artifacts/ocr-${stamp}`);
const fixtureApp = resolve(root, "build/macOS Computer Use OCR Fixture.app");
const caches = resolve(homedir(), "Library/Caches/macos-computer-use");
const socket = socketPath();
await mkdir(resolve(fixtureApp, "Contents/MacOS"), { recursive: true });
await mkdir(dir, { recursive: true });
await mkdir(caches, { recursive: true, mode: 0o700 });
await writeFile(
  resolve(fixtureApp, "Contents/Info.plist"),
  `<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>dev.novnski.macos-computer-use.fixture.ocr</string><key>CFBundleName</key><string>macOS Computer Use OCR Fixture</string><key>CFBundleExecutable</key><string>macos-computer-use-ocr-fixture</string><key>CFBundlePackageType</key><string>APPL</string></dict></plist>`,
);
const compiled = spawnSync(
  "xcrun",
  [
    "swiftc",
    "-swift-version",
    "5",
    "-framework",
    "AppKit",
    "e2e/OcrFixture.swift",
    "-o",
    resolve(fixtureApp, "Contents/MacOS/macos-computer-use-ocr-fixture"),
  ],
  { cwd: root, encoding: "utf8" },
);
await writeFile(
  resolve(dir, "compile-fixture.log"),
  compiled.stdout + compiled.stderr,
);
assert.equal(compiled.status, 0, `Compile fixture; see ${dir}`);

// One stable worker path for every suite, so macOS keeps a single capture approval. This script
// is meant to run inside the lockf-held command (see the Repeat line).
const workerApp = await stageTestWorker(root);
process.env.MACOS_COMPUTER_USE_SOCKET_PATH = socket;
process.env.MACOS_COMPUTER_USE_WORKER_MODE = "daemon";
const { NativeWorker } = await import("../src/native.js");
const control = new NativeWorker();
const client = new Client({ name: "ocr-e2e", version: "1" });
await client.connect(
  new StdioClientTransport({
    command: process.execPath,
    args: [resolve(root, "dist/server.js")],
    stderr: "pipe",
    env: process.env as Record<string, string>,
  }),
);

type Box = { x: number; y: number; width: number; height: number };
type Line = {
  id: string;
  text: string;
  confidence: number;
  bounds: Box;
  words?: { id: string; text: string; bounds: Box }[];
};
type Ocr = {
  engine: string;
  revision: number;
  level: string;
  levelFallback?: string;
  languages: string[];
  supportedLanguages: string[];
  coordinateSpace: string;
  capture: {
    windowId: number;
    bounds: Box;
    pixelWidth: number;
    pixelHeight: number;
    scale: number;
  };
  lines: Line[];
  lineCount: number;
  truncated: boolean;
  blankCapture: boolean;
  maskedSecureFields: number;
  modelState?: string;
  region?: Box;
  structure?: Record<string, unknown>;
  timings: Record<string, number>;
};
type TextRead = {
  observationId: string;
  windows: { windowId: number }[];
  elements?: {
    title: string;
    value: string;
    description: string;
    role: string;
  }[];
  screenshot?: unknown;
  ocr: Ocr;
};
type FixtureState = {
  pid: number;
  mode: string;
  frontmost: boolean;
  clicks: {
    target: string;
    x: number;
    y: number;
    active?: boolean;
    keyWindow?: boolean;
  }[];
  window: Box;
  windowScale: number;
  screens: { frame: Box; scale: number }[];
  items?: { key: string; text: string; rect: Box }[];
};

const records: Record<string, unknown>[] = [];
const checks: { name: string; passed: boolean; detail?: unknown }[] = [];
function check(name: string, passed: boolean, detail?: unknown) {
  checks.push({ name, passed, ...(detail === undefined ? {} : { detail }) });
  if (!passed) console.error(`FAIL ${name}: ${JSON.stringify(detail)}`);
  return passed;
}
// Paired reads refuse when the app, window, AX state or input changed during capture. On a
// shared desktop that happens; re-reading is safe (reads are never actions) and is recorded.
const readRetries: { name: string; code: string }[] = [];
const transient = ["observation_changed", "observation_incomplete"];
async function call(
  name: string,
  args: Record<string, unknown>,
  error?: string | true,
) {
  let started = performance.now();
  let result = await client.callTool({ name, arguments: args });
  for (let retry = 0; retry < 3 && !error; retry++) {
    const code = (result.structuredContent as { error?: { code: string } })
      ?.error?.code;
    if (
      !["macos_read_text", "macos_observe"].includes(name) ||
      !code ||
      !transient.includes(code)
    )
      break;
    readRetries.push({ name, code });
    await Bun.sleep(400);
    started = performance.now();
    result = await client.callTool({ name, arguments: args });
  }
  const elapsedMs = Math.round((performance.now() - started) * 10) / 10;
  const output = result.structuredContent as
    | {
        ok: boolean;
        data?: Record<string, unknown>;
        error?: { code: string; message: string };
      }
    | undefined;
  const images = result.content.filter((item) => item.type === "image");
  records.push({
    name,
    args,
    elapsedMs,
    imageItems: images.length,
    output: output
      ? {
          ok: output.ok,
          error: output.error,
          // Keep records readable: drop AX elements and OCR line lists (summarised in checks).
          data: output.data
            ? Object.fromEntries(
                Object.entries(output.data).map(([key, value]) =>
                  key === "elements"
                    ? [key, `[${(value as unknown[]).length} elements]`]
                    : key === "ocr"
                      ? [
                          key,
                          {
                            ...(value as Ocr),
                            lines: `[${(value as Ocr).lines.length} lines]`,
                            supportedLanguages: (value as Ocr)
                              .supportedLanguages?.length,
                          },
                        ]
                      : [key, value],
                ),
              )
            : undefined,
        }
      : result.content.map((item) =>
          item.type === "image" ? { type: "image" } : item,
        ),
  });
  if (error) {
    assert.equal(
      result.isError,
      true,
      JSON.stringify(output ?? result.content),
    );
    if (typeof error === "string")
      assert.equal(output?.error?.code, error, JSON.stringify(output?.error));
  } else
    assert.notEqual(
      result.isError,
      true,
      JSON.stringify(output ?? result.content),
    );
  return { result, data: output?.data ?? {}, error: output?.error, elapsedMs };
}
/** A refusal check that records a failure instead of aborting the run. */
async function refused(
  label: string,
  name: string,
  args: Record<string, unknown>,
  code: string,
) {
  const outcome = await call(name, args, true).catch((error) => ({
    error: { code: "assertion", message: String(error) },
  }));
  check(label, outcome.error?.code === code, outcome.error);
  return outcome.error;
}
async function until<T>(
  read: () => Promise<T>,
  matches: (value: T) => boolean,
  timeout = 8000,
) {
  const deadline = Date.now() + timeout;
  while (true) {
    const value = await read().catch(() => undefined);
    if (value !== undefined && matches(value)) return value;
    assert.ok(Date.now() < deadline, `Timed out: ${JSON.stringify(value)}`);
    await Bun.sleep(50);
  }
}
const readState = async (path: string) =>
  JSON.parse(await readFile(path, "utf8")) as FixtureState;
const command = (path: string, value: string) =>
  writeFile(`${path}.cmd`, value);
const normalize = (value: string) => value.replace(/\s+/g, " ").trim();
const centre = (box: Box) => ({
  x: box.x + box.width / 2,
  y: box.y + box.height / 2,
});
function similarity(a: string, b: string) {
  const rows = Array.from({ length: a.length + 1 }, (_, i) => [i]);
  for (let j = 1; j <= b.length; j++) rows[0][j] = j;
  for (let i = 1; i <= a.length; i++)
    for (let j = 1; j <= b.length; j++)
      rows[i][j] = Math.min(
        rows[i - 1][j] + 1,
        rows[i][j - 1] + 1,
        rows[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1),
      );
  return 1 - rows[a.length][b.length] / Math.max(a.length, b.length, 1);
}
/** Expected strings vs recognized lines: exact line, containing line, or word box. */
function accuracy(ocr: Ocr, items: NonNullable<FixtureState["items"]>) {
  const lines = ocr.lines;
  const joined = normalize(lines.map((line) => line.text).join(" "));
  return items
    .filter((item) => !["approve", "reject"].includes(item.key))
    .map((item) => {
      const expected = normalize(item.text.replace("•", ""));
      const exact = lines.find((line) => normalize(line.text) === expected);
      const containing =
        exact ??
        lines.find((line) => normalize(line.text).includes(expected)) ??
        undefined;
      const word = lines
        .flatMap((line) => line.words ?? [])
        .find((candidate) => candidate.text === expected);
      const best = [...lines].sort(
        (a, b) =>
          similarity(normalize(b.text), expected) -
          similarity(normalize(a.text), expected),
      )[0];
      const found = Boolean(containing) || joined.includes(expected);
      const box = exact?.bounds ?? word?.bounds;
      const expectedCentre = centre(item.rect);
      const error = box
        ? {
            dx: Math.round((centre(box).x - expectedCentre.x) * 10) / 10,
            dy: Math.round((centre(box).y - expectedCentre.y) * 10) / 10,
          }
        : undefined;
      return {
        key: item.key,
        expected,
        found,
        exact: Boolean(exact),
        recognized: containing?.text ?? best?.text,
        similarity:
          Math.round(
            similarity(
              normalize(containing?.text ?? best?.text ?? ""),
              expected,
            ) * 1000,
          ) / 1000,
        confidence: (exact ?? containing)?.confidence,
        centreError: error,
        coordinateOk: error
          ? Math.abs(error.dx) <= Math.max(4, item.rect.width * 0.1) &&
            Math.abs(error.dy) <= Math.max(4, item.rect.height * 0.35)
          : undefined,
      };
    });
}
const median = (values: number[]) =>
  [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)];

const fixtureStatePath = resolve(dir, "fixture.json");
const blockerStatePath = resolve(dir, "blocker.json");
const launched: BackgroundApp[] = [];
let status: "passed" | "failed" | "blocked" = "failed";
let blockedReason: string | undefined;
const summary: Record<string, unknown> = {};
// This suite never activates an app; the user's frontmost app is checked again at the end.
const focusAtStart = frontmostApp();
try {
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
    status = "blocked";
    blockedReason =
      "The build worker lacks Accessibility or Screen Recording; OCR UI verification cannot run.";
    throw new Error(blockedReason);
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
  let fixture = await readState(fixtureStatePath);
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
      skipped: "accurate recognition quality and document structure checks",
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
  summary.structure = {
    macOS: major,
    available: structure?.available,
    paragraphs: structure?.paragraphs?.length,
    lists: structure?.lists?.map((list) =>
      list.items.map((entry) => entry.text),
    ),
    tables: structure?.tables?.map((table) => ({
      rows: table.rowCount,
      columns: table.columnCount,
      cells: table.cells.map(
        (cell) => `${cell.row},${cell.column}:${cell.text}`,
      ),
    })),
    title: structure?.title?.text,
    error: structure?.error,
  };
  if (major >= 26 && fellBack)
    check(
      "document structure degrades to flat lines where Vision cannot run it",
      structure?.available === false && typeof structure?.error === "string",
      summary.structure,
    );
  else if (major >= 26) {
    check(
      "document structure is available on macOS 26+",
      structure?.available === true,
      structure?.error,
    );
    const table = structure?.tables?.find((entry) =>
      entry.cells.some((cell) => normalize(cell.text) === "1204"),
    );
    check(
      "document table recovers the drawn grid",
      Boolean(
        table &&
          table.rowCount === 4 &&
          table.columnCount === 3 &&
          table.cells.some(
            (cell) =>
              cell.row === 1 &&
              cell.column === 1 &&
              normalize(cell.text) === "1204",
          ) &&
          table.cells.some(
            (cell) =>
              cell.row === 3 &&
              cell.column === 2 &&
              normalize(cell.text) === "9.75",
          ),
      ),
      summary.structure,
    );
    check(
      "document paragraphs include the wrapped paragraph and link line ids",
      Boolean(
        structure?.paragraphs?.some(
          (paragraph) =>
            similarity(
              normalize(paragraph.text),
              normalize(item("paragraph").text),
            ) > 0.9 && paragraph.lineIds.length >= 2,
        ),
      ),
      structure?.paragraphs?.map((paragraph) => [
        paragraph.text,
        paragraph.lineIds.length,
      ]),
    );
    summary.structureListDetected = Boolean(
      structure?.lists?.some((list) =>
        list.items.some((entry) =>
          entry.text.includes("Ship the canvas build"),
        ),
      ),
    );
  } else
    check(
      "document structure reports unavailable below macOS 26",
      structure?.available === false,
      structure,
    );

  // 3. Screenshot + overlay artifact of what OCR saw.
  const shot = await client.callTool({
    name: "macos_screenshot",
    arguments: { app, windowId: ocr.capture.windowId },
  });
  const image = shot.content.find((entry) => entry.type === "image") as
    | { data: string }
    | undefined;
  if (image) {
    await writeFile(
      resolve(dir, "fixture.png"),
      Buffer.from(image.data, "base64"),
    );
    const scale = ocr.capture.scale;
    const rects = ocr.lines
      .map((line) => {
        const x = (line.bounds.x - ocr.capture.bounds.x) * scale;
        const y = (line.bounds.y - ocr.capture.bounds.y) * scale;
        return `<rect x="${x}" y="${y}" width="${line.bounds.width * scale}" height="${line.bounds.height * scale}" fill="none" stroke="#e0218a" stroke-width="2"><title>${line.id} ${line.text.replace(/[<&"]/g, "")} (${line.confidence})</title></rect>`;
      })
      .join("\n");
    await writeFile(
      resolve(dir, "ocr-overlay.svg"),
      `<svg xmlns="http://www.w3.org/2000/svg" width="${ocr.capture.pixelWidth}" height="${ocr.capture.pixelHeight}"><image href="fixture.png" width="${ocr.capture.pixelWidth}" height="${ocr.capture.pixelHeight}"/>\n${rects}\n</svg>\n`,
    );
  }

  // 4. Fast level, region crop and language hints.
  const fast = (await call("macos_read_text", { app, level: "fast" }))
    .data as unknown as TextRead;
  const fastRows = accuracy(fast.ocr, items);
  summary.fast = {
    found: fastRows.filter((row) => row.found).length,
    exact: fastRows.filter((row) => row.exact).length,
    total: fastRows.length,
    supportedLanguages: fast.ocr.supportedLanguages,
    rows: fastRows.map((row) => ({
      key: row.key,
      found: row.found,
      recognized: row.recognized,
    })),
  };
  check(
    "fast level recognizes most strings",
    fastRows.filter((row) => row.found).length >= fastRows.length * 0.6,
    summary.fast,
  );
  summary.accurateLanguages = ocr.supportedLanguages;
  const cells = items.filter((entry) => entry.key.startsWith("cell-"));
  const left = Math.min(...cells.map((cell) => cell.rect.x)) - 8;
  const top = Math.min(...cells.map((cell) => cell.rect.y)) - 8;
  const region = {
    x: left,
    y: top,
    width:
      Math.max(...cells.map((cell) => cell.rect.x + cell.rect.width)) -
      left +
      8,
    height:
      Math.max(...cells.map((cell) => cell.rect.y + cell.rect.height)) -
      top +
      8,
  };
  const cropped = (
    await call("macos_read_text", { app, region, includeWords: true })
  ).data as unknown as TextRead;
  const inside = (box: Box) =>
    centre(box).x >= region.x - 1 &&
    centre(box).x <= region.x + region.width + 1 &&
    centre(box).y >= region.y - 1 &&
    centre(box).y <= region.y + region.height + 1;
  const croppedText = normalize(
    cropped.ocr.lines.map((line) => line.text).join(" "),
  );
  const fullWords = ocr.lines.flatMap((line) => line.words ?? []);
  const shifts = cropped.ocr.lines
    .flatMap((line) => line.words ?? [])
    .flatMap((word) => {
      const same = fullWords.find((other) => other.text === word.text);
      return same
        ? [
            Math.max(
              Math.abs(centre(same.bounds).x - centre(word.bounds).x),
              Math.abs(centre(same.bounds).y - centre(word.bounds).y),
            ),
          ]
        : [];
    });
  summary.region = {
    region,
    lines: cropped.ocr.lines.map((line) => line.text),
    maxShiftVsFullRead: Math.max(0, ...shifts),
  };
  check(
    "region crop returns only text inside the region",
    cropped.ocr.lines.length > 0 &&
      cropped.ocr.lines.every((line) => inside(line.bounds)),
    summary.region,
  );
  check(
    "region crop finds every table cell",
    cells.every((cell) => croppedText.includes(normalize(cell.text))),
    croppedText,
  );
  check(
    "region crop coordinates agree with the full read",
    // Vision's boxes vary by a few points between reads, more on a 1x display (fixtures open on
    // the display without the pointer); a mapping error would be off by tens of points.
    shifts.length > 0 && Math.max(...shifts) <= 4,
    shifts,
  );
  const german = await call("macos_read_text", {
    app,
    languages: ["de"],
    languageCorrection: false,
  });
  check(
    "language hint resolves to a supported locale",
    ((german.data as unknown as TextRead).ocr.languages[0] ?? "").startsWith(
      "de",
    ),
    (german.data as unknown as TextRead).ocr.languages,
  );
  const unsupported = await refused(
    "unsupported language is refused",
    "macos_read_text",
    { app, languages: ["xx-YY"] },
    "unsupported_language",
  );
  check(
    "unsupported language error lists supported languages",
    /Supported: .*en-US/.test(unsupported?.message ?? ""),
    unsupported,
  );
  await refused(
    "region outside the window is refused",
    "macos_read_text",
    { app, region: { x: -50000, y: -50000, width: 10, height: 10 } },
    "invalid_region",
  );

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
  fixture = await until(
    () => readState(fixtureStatePath),
    (value) => value.clicks.length > before,
  );
  const hit = fixture.clicks[fixture.clicks.length - 1];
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
    (await readState(fixtureStatePath)).clicks.length === fixture.clicks.length,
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
    `move ${fixture.window.x + 30} ${fixture.window.y + 24}`,
  );
  await until(
    () => readState(fixtureStatePath),
    (value) => Math.abs(value.window.x - fixture.window.x - 30) < 1,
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
  fixture = await until(
    () => readState(fixtureStatePath),
    (value) => value.clicks.length > clicksBeforeMove,
  );
  const cuaHit = fixture.clicks[fixture.clicks.length - 1];
  const rejectRect = items.find((entry) => entry.key === "reject")?.rect;
  const movedReject = rejectRect
    ? { ...rejectRect, x: rejectRect.x + 30, y: rejectRect.y + 24 }
    : undefined;
  const scale = (jsLine.imageWidth ?? 0) / fixture.window.width;
  const cuaExpected =
    jsLine.center && scale > 0
      ? {
          x: fixture.window.x + jsLine.center[0] / scale,
          y: fixture.window.y + jsLine.center[1] / scale,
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
  const windowCentre = centre(fixture.window);
  const used = fixture.screens.find(
    (screen) =>
      windowCentre.x >= screen.frame.x &&
      windowCentre.x < screen.frame.x + screen.frame.width &&
      windowCentre.y >= screen.frame.y &&
      windowCentre.y < screen.frame.y + screen.frame.height,
  );
  summary.display = {
    screens: fixture.screens.length,
    used,
    window: fixture.window,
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

  // 12. Missing-permission and consent-pending branches are verified by reading the code only:
  // no permission is revoked and no unprivileged worker copy is ever launched.
  const source = await readFile(
    resolve(root, "native/TextRecognition.swift"),
    "utf8",
  );
  const observation = await readFile(
    resolve(root, "native/Observation.swift"),
    "utf8",
  );
  const capture = await readFile(resolve(root, "native/Capture.swift"), "utf8");
  const readTextBody = source.slice(source.indexOf("func readText("));
  const preflight = readTextBody.indexOf(
    'guard CGPreflightScreenCaptureAccess() else {\n            try fail("screen_recording_permission_required"',
  );
  const pairedRead = readTextBody.indexOf("try observeWithScreenshot(args)");
  check(
    "missing Screen Recording refuses read_text before capture (source inspection)",
    preflight >= 0 && pairedRead > preflight,
    { verifiedBy: "source inspection", preflight, pairedRead },
  );
  check(
    "missing Accessibility and consent-pending errors come from the shared paired capture (source inspection)",
    observation.includes("func observeWithScreenshot") &&
      observation.includes("try requireAX()") &&
      capture.includes("throw ScreenCaptureConsent.failure") &&
      capture.includes('code: "screen_recording_consent_required"'),
    {
      verifiedBy: "source inspection",
      currentConsent: (summary.permissions as Record<string, unknown>)
        .screenCapture,
    },
  );

  status = checks.every((entry) => entry.passed) ? "passed" : "failed";
} catch (error) {
  if (String(error).includes("screen_recording_consent_required")) {
    // macOS is waiting for the user to re-confirm Screen Recording: not a result either way.
    status = "blocked";
    blockedReason =
      "macOS Screen Recording confirmation is pending (screen_recording_consent_required); only the user can answer it.";
  } else if (status !== "blocked") {
    status = "failed";
    checks.push({ name: "uncaught", passed: false, detail: String(error) });
  }
  console.error(error);
} finally {
  try {
    const focus = assertUserFocusKept(focusAtStart, "ocr");
    summary.focus = { before: focusAtStart, ...focus };
    check("no test app took the user's focus", true, summary.focus);
  } catch (error) {
    summary.focus = { before: focusAtStart, error: String(error) };
    check("no test app took the user's focus", false, summary.focus);
    status = "failed";
  }
  await client.callTool({ name: "turn_ended", arguments: {} }).catch(() => {});
  await client.close().catch(() => {});
  for (const entry of launched) entry.kill();
  await control.request("shutdown_if_idle").catch(() => {});
  control.close();
  // The workers exit without unlinking their private sockets; remove this run's paths.
  await Bun.sleep(500);
  for (const file of [socket, `${socket}.lock`])
    await rm(file, { force: true }).catch(() => {});
  const result = {
    status,
    passed: status === "passed",
    ...(blockedReason ? { blockedReason } : {}),
    counts: {
      passed: checks.filter((entry) => entry.passed).length,
      failed: checks.filter((entry) => !entry.passed).length,
    },
    machine: {
      macOS: execFileSync("sw_vers", ["-productVersion"], {
        encoding: "utf8",
      }).trim(),
      arch: process.arch,
    },
    summary,
    readRetries,
    checks,
    records,
  };
  await writeFile(resolve(dir, "result.json"), JSON.stringify(result, null, 2));
  console.log(
    JSON.stringify({
      status,
      counts: result.counts,
      artifact: resolve(dir, "result.json"),
    }),
  );
  process.exit(status === "passed" ? 0 : status === "blocked" ? 2 : 1);
}
