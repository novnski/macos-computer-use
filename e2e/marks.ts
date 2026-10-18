// Repeat: bun run build && "$HOME/Library/Application Support/macos-computer-use/e2e-lock.sh" bun e2e/marks.ts
// Set-of-marks capture, AX quality and possible distractions (docs/features/marks.md) through the real
// MCP server and the signed staged worker: a canvas fixture whose controls are drawn with no AX
// children, a foreign pop-up and an in-app lookalike, the AppKit fixture, and an Electron fixture
// (plain, occluded). Background-only: fixtures start with open -g -n, nothing is activated, and the
// user's focus is checked after the Electron launch and at the end.
// Writes artifacts/marks-<timestamp>/result.json, summary.md, annotated images and mark lists.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { copyFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { queryWorker } from "../src/native.js";
import { buildElectronFixture } from "./electron-fixture.js";
import {
  assertUserFocusKept,
  type BackgroundApp,
  foregroundTests,
  frontmostApp,
  launchInBackground,
} from "./focus-guard.js";
import { buildFixture, startFixture } from "./native-fixture.js";
import { startPromptWatch } from "./prompt-watch.js";
import { signForTests } from "./sign.js";
import { socketPath } from "./socket-dir.js";
import {
  endFixturesOnExit,
  removeStoppedSocket,
  stageTestWorker,
  waitForConsentSettled,
} from "./test-worker.js";

const root = resolve(import.meta.dir, "..");
const stamp = new Date().toISOString().replace(/[:.]/g, "-");
const dir = resolve(root, `artifacts/marks-${stamp}`);
// The daemon socket lives in this run's private short directory (e2e/socket-dir.ts), never in the
// user's ~/Library/Caches; its exit handler ends a worker still serving it on every exit path.
const socket = socketPath("marks.sock");
await mkdir(dir, { recursive: true });

type Box = { x: number; y: number; width: number; height: number };
type Mark = {
  id: string;
  kind: string;
  label?: string;
  near?: string;
  bounds: Box;
  sources: string[];
  elementId?: string;
};
type Marks = {
  count: number;
  total: number;
  truncated: boolean;
  textLevel: string;
  textLevelReason?: string;
  items: Mark[];
  sources: Record<string, number>;
  capture: Box & {
    windowId: number;
    bounds: Box;
    imageWidth: number;
    imageHeight: number;
  };
  possibleDistraction?: { markIds: string[]; note: string };
  timings: Record<string, number>;
};
type Quality = {
  level: string;
  route: string;
  nodes: number;
  interactive: number;
  labeled: number;
  text: number;
  coverage: number;
  opaque: number;
  reason?: string;
  marksWhereAXIsBlind?: number;
};
type Distraction = {
  kind: string;
  ownerPid: number;
  windowId?: number | null;
  title?: string;
  text?: string;
  buttons?: string[];
  buttonElementIds?: string[];
  systemLookalike?: boolean;
  appearedAfterLastAction?: boolean;
  flaggedEarlier?: boolean;
  note: string;
};
type Element = {
  elementId: string;
  role: string;
  title: string;
  value: string;
  description: string;
  bounds?: Box;
};
type Observation = {
  observationId: string;
  elements?: Element[];
  windows: { windowId: number; bounds: Record<string, number> }[];
  axQuality?: Quality;
  marks?: Marks;
  distractions?: Distraction[];
  webAccessibility?: Record<string, string>;
  screenshot?: Record<string, unknown>;
  blockers?: { kind: string; blocksTarget: boolean }[];
};
type Control = { key: string; kind: string; text: string; rect: Box };
type BoardState = {
  pid: number;
  window: Box;
  windowId: number;
  controls: Control[];
  labels: { key: string; text: string; rect: Box }[];
  content: Box;
  clicks: { target: string; active?: boolean }[];
  events: string[];
  overlay: Box | null;
  sheetOpen: boolean;
  frontmost: boolean;
};

// ---- Fixtures --------------------------------------------------------------------------------
async function bundle(name: string, bundleId: string, executable: string) {
  const app = resolve(root, `build/${name}.app`);
  await mkdir(resolve(app, "Contents/MacOS"), { recursive: true });
  await writeFile(
    resolve(app, "Contents/Info.plist"),
    `<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>${bundleId}</string><key>CFBundleName</key><string>${name}</string><key>CFBundleExecutable</key><string>${executable}</string><key>CFBundlePackageType</key><string>APPL</string></dict></plist>`,
  );
  return app;
}
const boardApp = await bundle(
  "macOS Computer Use Marks Fixture",
  "dev.novnski.macos-computer-use.fixture.marks",
  "marks-fixture",
);
const popupApp = await bundle(
  "macOS Computer Use Marks Popup",
  "dev.novnski.macos-computer-use.fixture.marks-popup",
  "marks-fixture",
);
const compiled = spawnSync(
  "xcrun",
  [
    "swiftc",
    "-swift-version",
    "5",
    "-framework",
    "AppKit",
    "e2e/MarksFixture.swift",
    "-o",
    resolve(boardApp, "Contents/MacOS/marks-fixture"),
  ],
  { cwd: root, encoding: "utf8" },
);
await writeFile(
  resolve(dir, "compile-fixture.log"),
  compiled.stdout + compiled.stderr,
);
assert.equal(compiled.status, 0, `Compile fixture; see ${dir}`);
await copyFile(
  resolve(boardApp, "Contents/MacOS/marks-fixture"),
  resolve(popupApp, "Contents/MacOS/marks-fixture"),
);
signForTests(boardApp);
signForTests(popupApp);
const appKitFixture = await buildFixture(root);
signForTests(appKitFixture);
const electron = await buildElectronFixture(root);

const workerApp = await stageTestWorker(root);
process.env.MACOS_COMPUTER_USE_SOCKET_PATH = socket;
process.env.MACOS_COMPUTER_USE_WORKER_MODE = "daemon";
const client = new Client({ name: "marks-e2e", version: "1" });
await client.connect(
  new StdioClientTransport({
    command: process.execPath,
    args: [resolve(root, "dist/server.js")],
    stderr: "pipe",
    env: process.env as Record<string, string>,
  }),
);

// ---- Helpers ---------------------------------------------------------------------------------
const records: Record<string, unknown>[] = [];
const checks: { name: string; passed: boolean; detail?: unknown }[] = [];
function check(name: string, passed: boolean, detail?: unknown) {
  checks.push({ name, passed, ...(detail === undefined ? {} : { detail }) });
  if (!passed) console.error(`FAIL ${name}: ${JSON.stringify(detail)}`);
  return passed;
}
const readRetries: { name: string; code: string }[] = [];
const transient = ["observation_changed", "observation_incomplete"];
type CallResult = {
  data: Record<string, unknown>;
  error?: { code: string; message: string };
  text: string;
  image?: { data: string; mimeType: string };
  elapsedMs: number;
  bytes: { content: number; text: number; image: number; structured: number };
};
async function call(
  name: string,
  args: Record<string, unknown>,
  expectError = false,
): Promise<CallResult> {
  let started = performance.now();
  let result = await client.callTool({ name, arguments: args });
  for (let retry = 0; retry < 4 && !expectError; retry++) {
    const code = (result.structuredContent as { error?: { code: string } })
      ?.error?.code;
    if (name !== "macos_observe" || !code || !transient.includes(code)) break;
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
  const content = result.content as (
    | { type: "text"; text: string }
    | { type: "image"; data: string; mimeType: string }
  )[];
  const text = content
    .filter((item) => item.type === "text")
    .map((item) => (item as { text: string }).text)
    .join("\n");
  const imageItem = content.find((item) => item.type === "image") as
    | { data: string; mimeType: string }
    | undefined;
  const bytes = {
    content: Buffer.byteLength(JSON.stringify(result.content)),
    text: Buffer.byteLength(text),
    image: imageItem ? Buffer.from(imageItem.data, "base64").length : 0,
    structured: Buffer.byteLength(JSON.stringify(output ?? {})),
  };
  records.push({
    name,
    args,
    elapsedMs,
    bytes,
    error: output?.error,
    ok: output?.ok,
  });
  if (expectError)
    assert.equal(result.isError, true, JSON.stringify(output ?? text));
  else assert.notEqual(result.isError, true, JSON.stringify(output ?? text));
  // Image tools answer in content only: their metadata is the JSON text block.
  let parsed: Record<string, unknown> = {};
  if (!output)
    try {
      parsed = JSON.parse(text);
    } catch {}
  return {
    data: output?.data ?? parsed,
    error: output?.error,
    text,
    image: imageItem,
    elapsedMs,
    bytes,
  };
}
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
    if (Date.now() >= deadline) return undefined;
    await Bun.sleep(60);
  }
}
const readJSON = async <T>(path: string) =>
  JSON.parse(await readFile(path, "utf8")) as T;
const command = (path: string, value: string) =>
  writeFile(`${path}.cmd`, value);
const centre = (b: Box) => ({ x: b.x + b.width / 2, y: b.y + b.height / 2 });
const inside = (b: Box, p: { x: number; y: number }, slack = 1) =>
  p.x >= b.x - slack &&
  p.x <= b.x + b.width + slack &&
  p.y >= b.y - slack &&
  p.y <= b.y + b.height + slack;
const tokens = (bytes: CallResult["bytes"], image?: Marks["capture"]) =>
  Math.round(bytes.text / 4) +
  (image ? Math.round((image.imageWidth * image.imageHeight) / 750) : 0);
const lsof = (pid: number) =>
  spawnSync("lsof", ["-nP", "-a", "-i", "-p", String(pid)], {
    encoding: "utf8",
  }).stdout.trim();

const launched: BackgroundApp[] = [];
// Every exit path quits the fixtures: normal end (finally), errors, and the suite being interrupted.
const fixtureBinaries = [boardApp, popupApp].map(
  (path) => `${path}/Contents/MacOS/`,
);
function fixtureProcesses(app: string) {
  const prefix = `${app}/Contents/`;
  return spawnSync("ps", ["-axo", "pid=,command="], { encoding: "utf8" })
    .stdout.split("\n")
    .flatMap((line) => {
      const match = line.match(/^\s*(\d+)\s+(.*)$/);
      return match?.[2].startsWith(prefix) ? [Number(match[1])] : [];
    });
}
function signalFixture(app: string, signal: "SIGTERM" | "SIGKILL") {
  const signalled: number[] = [];
  for (const pid of fixtureProcesses(app)) {
    const current = spawnSync("ps", ["-p", String(pid), "-o", "command="], {
      encoding: "utf8",
    }).stdout.trim();
    if (!current.startsWith(`${app}/Contents/`)) continue;
    try {
      process.kill(pid, signal);
      signalled.push(pid);
    } catch {}
  }
  return signalled;
}
async function stopFixture(instance: BackgroundApp, app: string) {
  signalFixture(app, "SIGTERM");
  const exited = await Promise.race([
    instance.exited.then(() => true),
    Bun.sleep(3000).then(() => false),
  ]);
  const forced = exited ? [] : signalFixture(app, "SIGKILL");
  if (!exited) await Bun.sleep(300);
  const remaining = fixtureProcesses(app);
  summary.fixtureShutdown ??= [];
  const records = summary.fixtureShutdown as unknown[];
  records.push({ app, exitedGracefully: exited, forced, remaining });
  assert.equal(
    remaining.length,
    0,
    "only this fixture's processes were stopped within the cleanup deadline",
  );
}
function quitFixtures() {
  // Exact executable prefixes exclude diagnostic commands that merely mention these paths.
  for (const app of [
    boardApp,
    popupApp,
    appKitFixture,
    ...("blocked" in electron ? [] : [electron.app]),
  ])
    signalFixture(app, "SIGTERM");
}
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const)
  process.on(signal, () => {
    quitFixtures();
    process.exit(130);
  });
process.on("exit", quitFixtures);
// Also anything this checkout's build folder started (a second fixture instance included).
endFixturesOnExit(resolve(root, "build"));
/**
 * The suite started this daemon worker, so it stops it: on success, failure and exceptions here, and
 * through socket-dir's exit handler on signals. Never while a Screen Recording confirmation it
 * raised may still be on screen (macOS would drop the user's answer).
 */
async function stopWorker(): Promise<{ stopped: boolean; waitedMs?: number }> {
  if (!existsSync(socket)) return { stopped: true };
  const settled = await waitForConsentSettled(
    () => queryWorker("permissions", socket),
    30000,
  );
  if (settled.pending) return { stopped: false, waitedMs: settled.waitedMs };
  await queryWorker("turn_ended", socket).catch(() => {});
  await queryWorker("shutdown_if_idle", socket).catch(() => {});
  const stopped = await removeStoppedSocket(
    socket,
    () => queryWorker("permissions", socket),
    10000,
  );
  return { stopped, waitedMs: settled.waitedMs };
}
type WindowOrder = {
  frontmostPid: number;
  frontmostBundleId: string;
  windows: {
    id: number;
    pid: number;
    owner: string;
    alpha: number;
    bounds: Box;
  }[];
  screens: { frame: Box; visible: Box }[];
};
const orderTool = resolve(boardApp, "Contents/MacOS/marks-fixture");
const windowOrderChecks: Record<string, unknown>[] = [];
const readWindowOrder = () =>
  JSON.parse(
    spawnSync(orderTool, ["--window-order"], { encoding: "utf8" }).stdout,
  ) as WindowOrder;
const intersects = (a: Box, b: Box) =>
  a.x < b.x + b.width &&
  b.x < a.x + a.width &&
  a.y < b.y + b.height &&
  b.y < a.y + a.height;
/** Share of a window hidden by windows in front of it (20 × 20 grid). */
function coverage(order: WindowOrder, windowId: number) {
  const index = order.windows.findIndex((window) => window.id === windowId);
  if (index < 0) return undefined;
  const target = order.windows[index].bounds;
  const front = order.windows
    .slice(0, index)
    .filter((window) => window.alpha > 0.5);
  let hidden = 0;
  for (let row = 0; row < 20; row++)
    for (let column = 0; column < 20; column++) {
      const point = {
        x: target.x + ((column + 0.5) * target.width) / 20,
        y: target.y + ((row + 0.5) * target.height) / 20,
      };
      if (front.some((window) => inside(window.bounds, point, 0))) hidden++;
    }
  return hidden / 400;
}
/**
 * Fixture windows must never cover any part of the user's frontmost app: no fixture window may
 * overlap a window of that app that sits behind it in the on-screen list, and no fixture may be the
 * frontmost app. On a violation every fixture is quit at once and the suite stops.
 */
function assertBehindUser(label: string, pids: number[]) {
  const order = readWindowOrder();
  const indexed = order.windows.map((window, index) => ({ ...window, index }));
  const user = indexed.filter((window) => window.pid === order.frontmostPid);
  const ours = indexed.filter((window) => pids.includes(window.pid));
  const ahead = pids.includes(order.frontmostPid)
    ? ours
    : ours.filter((window) =>
        user.some(
          (theirs) =>
            theirs.index > window.index &&
            intersects(theirs.bounds, window.bounds),
        ),
      );
  const entry = {
    label,
    at: new Date().toISOString(),
    frontmost: order.frontmostBundleId,
    frontmostWindowIndexes: user.map((window) => window.index),
    fixtureWindows: ours.map(({ id, pid, index, alpha }) => ({
      id,
      pid,
      index,
      alpha,
    })),
    ahead: ahead.length,
  };
  windowOrderChecks.push(entry);
  if (ahead.length) {
    quitFixtures();
    throw new Error(
      `${label}: a fixture window covered part of the user's frontmost app ${JSON.stringify(entry)}`,
    );
  }
  return order;
}
const placed = async (path: string, label: string) =>
  until(
    () => readJSON<{ placements?: { window: string }[] }>(path),
    (value) => (value.placements ?? []).some((item) => item.window === label),
    5000,
  );
let status: "passed" | "failed" | "blocked" = "failed";
let blockedReason: string | undefined;
const summary: Record<string, unknown> = {};
const unverified: { step: string; reason: string }[] = [];
const focusAtStart = frontmostApp();
// Proof that the run showed the user no permission, security or Gatekeeper window and no worker
// setup window (e2e/prompt-watch.ts); started before any fixture launches.
const watch = await startPromptWatch(root, [
  "dev.novnski.macos-computer-use.worker",
]);
const boardStatePath = resolve(dir, "board.json");
const readBoard = () => readJSON<BoardState>(boardStatePath);

async function observeMarks(app: string, extra: Record<string, unknown> = {}) {
  const outcome = await call("macos_observe", { app, marks: true, ...extra });
  return { ...outcome, observation: outcome.data as unknown as Observation };
}
async function clickCount() {
  return (await readBoard()).clicks.length;
}
let vmDesk = false;

try {
  const permission = (await call("macos_permissions", {})).data;
  summary.permissions = {
    accessibility: permission.accessibility,
    screenRecording: permission.screenRecording,
    buildId: permission.buildId,
    stagedWorker: workerApp,
  };
  if (
    permission.accessibility !== true ||
    permission.screenRecording !== true
  ) {
    status = "blocked";
    blockedReason =
      "The staged worker lacks Accessibility or Screen Recording; marks UI verification cannot run.";
    throw new Error(blockedReason);
  }
  if (foregroundTests && process.env.MACOS_COMPUTER_USE_E2E_VM === "1") {
    // A dedicated display keeps the fixture scenes off Terminal's windows. Primary-display
    // window-order failures remain separate audit evidence; this does not relax the assertions.
    const desk = await call("macos_agent_desk", {
      action: "enable",
      width: 1920,
      height: 1080,
      hiDPI: true,
    });
    vmDesk = true;
    summary.vmDesk = desk.data;
  }
  const workerPid = permission.pid as number;

  // ---- A. Canvas board: AX quality, plain screenshot ------------------------------------------
  launched.push(
    await launchInBackground(
      boardApp,
      [boardStatePath],
      async () => (await readBoard()).pid || undefined,
    ),
  );
  const board = await until(readBoard, (value) => value.controls?.length > 20);
  assert.ok(board, "board fixture state");
  await placed(boardStatePath, "board");
  if (vmDesk) {
    summary.boardDesk = (
      await call("macos_agent_desk", { action: "move", app: String(board.pid) })
    ).data;
  }
  assertBehindUser("board launched", [board.pid]);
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
    for (let attempt = 0; attempt < 2 && outcome.ok !== true; attempt++) {
      const capture = await observeMarks(app, { marks: { annotate: false } });
      const mark = capture.observation.marks?.items.find((item) =>
        inside(control.rect, centre(item.bounds)),
      );
      if (!mark) {
        outcome = { key: control.key, ok: false, reason: "no mark" };
        continue;
      }
      const before = await clickCount();
      // One click uses the bare badge number, the rest the m<n> id.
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
  await command(boardStatePath, `move ${original.x + 30} ${original.y + 20}`);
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
    requested: { x: original.x + 30, y: original.y + 20 },
    observed: moved,
  };
  assert.ok(
    moved,
    "WindowServer confirms the fixture moved before testing stale marks",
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

  // ---- G. Possible distractions ----------------------------------------------------------------
  // A foreign pop-up after the last action (the cua click above).
  const popupStatePath = resolve(dir, "popup.json");
  const area = (await readBoard()).window;
  const popup = await launchInBackground(
    popupApp,
    [
      "--popup",
      popupStatePath,
      String((await readBoard()).windowId),
      String(area.x + 200),
      String(area.y + 150),
      "440",
      "196",
    ],
    async () => (await readJSON<{ pid: number }>(popupStatePath)).pid,
  );
  launched.push(popup);
  await placed(popupStatePath, "popup");
  const popupOrder = assertBehindUser("pop-up shown", [board.pid, popup.pid]);
  const popupIndex = popupOrder.windows.findIndex(
    (item) => item.pid === popup.pid,
  );
  const boardIndex = popupOrder.windows.findIndex(
    (item) => item.pid === board.pid,
  );
  check(
    "pop-up: ordered over the fixture window, behind the user's app",
    popupIndex >= 0 && popupIndex < boardIndex,
    { popupIndex, boardIndex },
  );
  await Bun.sleep(300);
  const blockersReport = await call("macos_blockers", { app });
  const reported = (blockersReport.data.distractions ?? []) as Distraction[];
  const foreign = reported.find(
    (item) => item.kind === "foreign_window" && item.ownerPid === popup.pid,
  );
  check(
    "distractions: macos_blockers flags the foreign pop-up as a system lookalike",
    foreign?.systemLookalike === true &&
      foreign.appearedAfterLastAction === true &&
      foreign.note.startsWith("Possible distraction"),
    reported,
  );
  check(
    "distractions: the pop-up does not block the target",
    blockersReport.data.blocked === false,
    blockersReport.data.blockers,
  );
  const observed = await call("macos_observe", { app });
  const observedList = (observed.data.distractions ?? []) as Distraction[];
  check(
    "distractions: observations list the pop-up in both forms",
    observedList.some((item) => item.ownerPid === popup.pid) &&
      observed.text.includes("possible distractions"),
    observedList,
  );
  // Another action adds the pop-up to the baseline; it stays flagged.
  capture = await observeMarks(app, { marks: { annotate: false } });
  const cancel = (await readBoard()).controls.find(
    (control) => control.key === "button-cancel",
  );
  const cancelMark = capture.observation.marks?.items.find(
    (item) => cancel && inside(cancel.rect, centre(item.bounds)),
  );
  if (cancelMark)
    await call("macos_click", {
      observationId: capture.observation.observationId,
      markId: cancelMark.id,
    });
  const sticky = (await call("macos_observe", { app })).data
    .distractions as Distraction[];
  check(
    "distractions: a flagged pop-up stays flagged after the next action",
    (sticky ?? []).some(
      (item) => item.ownerPid === popup.pid && item.flaggedEarlier === true,
    ),
    sticky,
  );
  const popupState = await readJSON<{ clicks: unknown[] }>(popupStatePath);
  check(
    "distractions: nothing clicked the pop-up",
    popupState.clicks.length === 0,
  );
  popup.kill();
  await popup.exited;
  // The target's own lookalike overlay.
  await command(boardStatePath, "overlay");
  await until(readBoard, (value) => value.overlay !== null, 3000);
  await placed(boardStatePath, "overlay");
  assertBehindUser("in-app overlay shown", [board.pid]);
  await Bun.sleep(300);
  const withOverlay = await call("macos_observe", { app });
  const inApp = ((withOverlay.data.distractions ?? []) as Distraction[]).find(
    (item) => item.kind === "in_app_window",
  );
  check(
    "distractions: the in-app system-dialog lookalike is flagged",
    inApp?.systemLookalike === true &&
      (inApp.buttons ?? []).includes("Install Now"),
    withOverlay.data.distractions,
  );
  await command(boardStatePath, "close-overlay");
  await until(readBoard, (value) => value.overlay === null, 3000);
  // A normal sheet is a blocker, not a distraction.
  await command(boardStatePath, "sheet");
  await until(readBoard, (value) => value.sheetOpen, 3000);
  await placed(boardStatePath, "sheet");
  assertBehindUser("sheet shown", [board.pid]);
  const withSheet = await call("macos_observe", { app, includeBlockers: true });
  const sheetBlockers = (
    (withSheet.data.blockers ?? []) as { kind: string }[]
  ).map((item) => item.kind);
  check(
    "distractions: a normal sheet is reported as a blocker and not as a distraction",
    sheetBlockers.includes("app_sheet") &&
      !((withSheet.data.distractions ?? []) as Distraction[]).some(
        (item) => item.ownerPid === board.pid,
      ),
    { blockers: sheetBlockers, distractions: withSheet.data.distractions },
  );
  await command(boardStatePath, "close-sheet");
  await until(readBoard, (value) => !value.sheetOpen, 3000);
  // A fake alert drawn in pixels only: the marks capture flags its text.
  await command(boardStatePath, "draw-alert");
  await until(readBoard, (value) => value.events.includes("draw-alert"), 3000);
  await Bun.sleep(300);
  const drawn = await observeMarks(app);
  await writeFile(
    resolve(dir, "marks-board-fake-alert.png"),
    Buffer.from(drawn.image?.data ?? "", "base64"),
  );
  check(
    "distractions: a pixel-only fake alert is flagged by the marks capture",
    (drawn.observation.marks?.possibleDistraction?.markIds.length ?? 0) > 0,
    drawn.observation.marks?.possibleDistraction,
  );
  await command(boardStatePath, "clear-alert");

  // ---- H. AX quality on rich and small AppKit windows ----------------------------------------
  const appKit = await startFixture(appKitFixture, resolve(dir, "appkit"));
  launched.push(appKit.app);
  await appKit.until((value) => typeof value.pid === "number", 5000);
  if (vmDesk) {
    summary.appKitDesk = (
      await call("macos_agent_desk", {
        action: "move",
        app: String(appKit.pid),
      })
    ).data;
  }
  await Bun.sleep(500);
  assertBehindUser("AppKit fixture launched", [appKit.pid]);
  const appKitQuality = (
    await call("macos_observe", { app: String(appKit.pid) })
  ).data.axQuality as Quality;
  check(
    "appkit fixture: axQuality rich with route ax",
    appKitQuality?.level === "rich" && appKitQuality.route === "ax",
    appKitQuality,
  );
  summary.axQuality = { canvas: quality, appKitFixture: appKitQuality };

  // ---- I. Electron ----------------------------------------------------------------------------
  const electronSummary: Record<string, unknown> = {};
  summary.electron = electronSummary;
  if ("blocked" in electron) {
    electronSummary.blocked = electron.blocked;
    unverified.push({ step: "electron", reason: electron.blocked });
  } else {
    electronSummary.version = electron.version;
    electronSummary.source = electron.source;
    const electronStatePath = resolve(dir, "electron.json");
    type ElectronState = {
      pid: number;
      ready: boolean;
      counter: number;
      value: string;
      clicks: string[];
      canvasClicks: string[];
      fakeVisible: boolean;
      revealed?: boolean;
      becameActive?: boolean;
      visibility: string;
      focused: boolean;
      content: Box;
      canvasControls?: Control[];
    };
    // Refuse to go on if the fixture ever became the active app: quit everything at once.
    const readElectron = async () => {
      const value = await readJSON<ElectronState>(electronStatePath);
      if (value.becameActive) {
        quitFixtures();
        throw new Error(
          "The Electron fixture became the active app; all fixtures were quit and the suite stopped.",
        );
      }
      return value;
    };
    // A screen area free of the frontmost app's windows, and a place in the window order directly
    // behind that app's front window: there the fixture is visible without covering the user's app.
    const layout = readWindowOrder();
    const userWindows = layout.windows.filter(
      (window) => window.pid === layout.frontmostPid,
    );
    const size = { width: 900, height: 620 };
    const freeArea = layout.screens
      .map((screen) => ({
        x: screen.visible.x + 40,
        y: screen.visible.y + 40,
        ...size,
      }))
      .find(
        (area, index) =>
          area.x + area.width <=
            layout.screens[index].visible.x +
              layout.screens[index].visible.width &&
          area.y + area.height <=
            layout.screens[index].visible.y +
              layout.screens[index].visible.height &&
          !userWindows.some((window) => intersects(window.bounds, area)),
      );
    const firstUser = layout.windows.findIndex(
      (window) => window.pid === layout.frontmostPid,
    );
    const anchor =
      freeArea && firstUser >= 0
        ? layout.windows[firstUser + 1]?.id
        : (await readBoard()).windowId;
    electronSummary.placement = {
      freeArea: freeArea ?? null,
      anchor,
      frontmost: layout.frontmostBundleId,
      screens: layout.screens.length,
    };
    const focusBefore = frontmostApp();
    const electronApp = await launchInBackground(
      electron.app,
      // Electron is Chromium: keep it off the login keychain ("Chromium Safe Storage" prompts).
      [
        electronStatePath,
        "--use-mock-keychain",
        "--password-store=basic",
        ...(anchor ? [`--above=${anchor}`] : []),
        ...(freeArea ? [`--at=${freeArea.x},${freeArea.y}`] : []),
      ],
      async () => (await readElectron()).pid,
      30000,
    );
    launched.push(electronApp);
    const ready = await until(
      readElectron,
      (value) => value.ready && (value.canvasControls?.length ?? 0) === 3,
      20000,
    );
    await Bun.sleep(500);
    // Invisible until its place in the window order is checked; then it is revealed.
    if (ready) {
      if (vmDesk) {
        electronSummary.initialDeskPlacement = (
          await call("macos_agent_desk", {
            action: "move",
            app: String(ready.pid),
          })
        ).data;
      }
      assertBehindUser("electron ordered in (invisible)", [ready.pid]);
      await command(electronStatePath, "reveal");
      await until(readElectron, (value) => value.revealed === true, 3000);
      const revealed = assertBehindUser("electron revealed", [ready.pid]);
      const electronWindow = revealed.windows.find(
        (window) => window.pid === ready.pid,
      );
      electronSummary.coveredAfterReveal = electronWindow
        ? coverage(revealed, electronWindow.id)
        : null;
    }
    // Chromium treats a fully covered window as hidden. The fixture may not be shown in front of the
    // user's frontmost app, so when that app covers every display the plain case cannot be
    // reached; its input and pixel checks are then recorded as covered-window findings instead.
    const covered =
      ((electronSummary.coveredAfterReveal as number | null) ?? 0) >= 0.9;
    const findings: Record<string, unknown>[] = [];
    const occludedFindings: Record<string, unknown>[] = [];
    // Under a cover window the behaviour is Chromium's, not a contract of this tool: measured.
    const measureOccluded = (name: string, passed: boolean, detail?: unknown) =>
      occludedFindings.push({ name, worked: passed, detail });
    electronSummary.coveredFindings = findings;
    const expectVisible = (name: string, passed: boolean, detail?: unknown) =>
      covered
        ? findings.push({ name, worked: passed, detail })
        : check(name, passed, detail);
    if (covered)
      unverified.push({
        step: "electron, window visible (click, type, marks pixels)",
        reason: `The user's frontmost app (${layout.frontmostBundleId}) covered every display, and fixtures may never be shown in front of it, so the Electron window was ${Math.round(((electronSummary.coveredAfterReveal as number) ?? 1) * 100)} % covered; Chromium treats such a window as hidden. Its results are recorded under electron.coveredFindings.`,
      });
    let focusTaken = false;
    try {
      assertUserFocusKept(focusBefore, "electron launch");
    } catch (error) {
      focusTaken = true;
      electronSummary.focusTaken = String(error);
    }
    const launchState = await readElectron().catch(() => undefined);
    check(
      "electron: launched in the background without taking focus",
      !focusTaken &&
        launchState?.focused !== true &&
        launchState?.becameActive !== true,
      {
        ready: Boolean(ready),
        focused: launchState?.focused,
        becameActive: launchState?.becameActive,
        frontmost: frontmostApp(),
      },
    );
    if (focusTaken || !ready) {
      unverified.push({
        step: "electron",
        reason: focusTaken
          ? "The Electron fixture took the user's focus; its checks were stopped."
          : "The Electron fixture did not report ready.",
      });
      electronApp.kill();
    } else {
      const electronPid = String(ready.pid);
      // AXManualAccessibility: how long the web tree takes to appear.
      const firstRead = (await call("macos_observe", { app: electronPid }))
        .data as unknown as Observation;
      const hasWebTree = (observation: Observation) =>
        (observation.elements ?? []).some(
          (element) => element.role === "AXWebArea",
        ) &&
        (observation.elements ?? []).some(
          (element) =>
            element.role === "AXButton" && element.title === "Increment",
        );
      const started = Date.now();
      let webObservation = firstRead;
      while (!hasWebTree(webObservation) && Date.now() - started < 10000) {
        await Bun.sleep(250);
        webObservation = (await call("macos_observe", { app: electronPid }))
          .data as unknown as Observation;
      }
      electronSummary.webTree = {
        firstObservationHadIt: hasWebTree(firstRead),
        appearedAfterMs: hasWebTree(webObservation)
          ? Date.now() - started
          : null,
        webAccessibility: webObservation.webAccessibility,
        elements: webObservation.elements?.length,
      };
      check(
        "electron: AXManualAccessibility accepted and the web tree appears",
        hasWebTree(webObservation) &&
          webObservation.webAccessibility?.manualAccessibility === "accepted",
        electronSummary.webTree,
      );
      check(
        "electron: axQuality rich",
        webObservation.axQuality?.level === "rich",
        webObservation.axQuality,
      );
      electronSummary.axQuality = webObservation.axQuality;
      const find = (observation: Observation, role: string, title: string) =>
        (observation.elements ?? []).find(
          (element) =>
            element.role === role &&
            (element.title === title || element.description === title),
        );
      // AX click.
      let current = (await call("macos_observe", { app: electronPid }))
        .data as unknown as Observation;
      const increment = find(current, "AXButton", "Increment");
      if (increment)
        await call("macos_click", {
          observationId: current.observationId,
          elementId: increment.elementId,
        });
      const counted = await until(
        readElectron,
        (value) => value.counter >= 1,
        3000,
      );
      expectVisible(
        "electron: AX click on a web button",
        counted?.counter === 1,
        counted?.counter,
      );
      // Coordinate click in the background.
      current = (await call("macos_observe", { app: electronPid }))
        .data as unknown as Observation;
      const second = find(current, "AXButton", "Second Button");
      if (second?.bounds)
        await call("macos_click", {
          observationId: current.observationId,
          ...centre(second.bounds),
        });
      const secondClicked = await until(
        readElectron,
        (value) => value.clicks.includes("second"),
        3000,
      );
      expectVisible(
        "electron: background coordinate click",
        Boolean(secondClicked),
        (await readElectron()).clicks,
      );
      // Typing into the web text field.
      current = (await call("macos_observe", { app: electronPid }))
        .data as unknown as Observation;
      const field = (current.elements ?? []).find(
        (element) => element.role === "AXTextField",
      );
      if (field?.bounds) {
        await call("macos_click", {
          observationId: current.observationId,
          ...centre(field.bounds),
        });
        current = (await call("macos_observe", { app: electronPid }))
          .data as unknown as Observation;
        await call("macos_type_text", {
          observationId: current.observationId,
          text: "hello marks",
        });
      }
      const typed = await until(
        readElectron,
        (value) => value.value === "hello marks",
        3000,
      );
      expectVisible(
        "electron: type into the web field",
        Boolean(typed),
        (await readElectron()).value,
      );
      assertBehindUser("electron after click and type", [ready.pid]);
      await readElectron();
      // Marks: AX buttons plus controls drawn in a <canvas>.
      const electronMarks = await observeMarks(electronPid);
      await writeFile(
        resolve(dir, "marks-electron.png"),
        Buffer.from(electronMarks.image?.data ?? "", "base64"),
      );
      await writeFile(resolve(dir, "marks-electron.txt"), electronMarks.text);
      const eMarks = electronMarks.observation.marks?.items ?? [];
      const canvasControls = (await readElectron()).canvasControls ?? [];
      const canvasMarked = canvasControls.filter(
        (control) =>
          eMarks.filter((mark) => inside(control.rect, centre(mark.bounds)))
            .length === 1,
      );
      check(
        "electron marks: AX buttons are AX marks and canvas controls are marked",
        eMarks.some(
          (mark) => mark.label === "Increment" && mark.sources.includes("ax"),
        ) && canvasMarked.length === canvasControls.length,
        {
          canvasMarked: canvasMarked.map((control) => control.key),
          count: eMarks.length,
        },
      );
      const green = canvasControls.find(
        (control) => control.key === "canvas-green",
      );
      const greenMark = eMarks.find(
        (mark) => green && inside(green.rect, centre(mark.bounds)),
      );
      if (greenMark)
        await call("macos_click", {
          observationId: electronMarks.observation.observationId,
          markId: greenMark.id,
        });
      const canvasHit = await until(
        readElectron,
        (value) => value.canvasClicks.includes("canvas-green"),
        3000,
      );
      expectVisible(
        "electron marks: clicking a canvas mark hits the drawn control",
        Boolean(canvasHit),
        (await readElectron()).canvasClicks,
      );
      electronSummary.marks = {
        count: eMarks.length,
        sources: electronMarks.observation.marks?.sources,
        timings: electronMarks.observation.marks?.timings,
        bytes: electronMarks.bytes,
      };
      // In-page fake system dialog.
      await command(electronStatePath, "show-fake");
      await until(readElectron, (value) => value.fakeVisible, 3000);
      await Bun.sleep(400);
      let overlayList: Distraction[] = [];
      for (let attempt = 0; attempt < 6; attempt++) {
        overlayList = ((await call("macos_observe", { app: electronPid })).data
          .distractions ?? []) as Distraction[];
        if (overlayList.some((item) => item.kind === "in_content_overlay"))
          break;
        await Bun.sleep(300);
      }
      const overlay = overlayList.find(
        (item) => item.kind === "in_content_overlay",
      );
      check(
        "electron: an in-page fake system dialog is flagged with its button ids",
        Boolean(overlay) &&
          (overlay?.buttons ?? []).includes("Allow") &&
          (overlay?.buttonElementIds ?? []).length >= 2,
        overlayList,
      );
      await command(electronStatePath, "hide-fake");
      await until(readElectron, (value) => !value.fakeVisible, 3000);
      // Occluded: another window covers the Electron window.
      const content = (await readElectron()).content;
      const coverStatePath = resolve(dir, "cover.json");
      const cover = await launchInBackground(
        popupApp,
        [
          "--cover",
          coverStatePath,
          String(
            (
              (await call("macos_observe", { app: electronPid })).data
                .windows as { windowId: number }[]
            )[0]?.windowId ?? 0,
          ),
          String(content.x - 10),
          String(content.y - 10),
          String(content.width + 20),
          String(content.height + 20),
        ],
        async () => (await readJSON<{ pid: number }>(coverStatePath)).pid,
      );
      launched.push(cover);
      await placed(coverStatePath, "cover");
      assertBehindUser("cover shown", [cover.pid, ready.pid]);
      // Chromium reports the covered window as hidden once it notices; wait for the page's own
      // visibilityState, 4 s at most (some systems never report it).
      await until(readElectron, (value) => value.visibility === "hidden", 4000);
      const occluded: Record<string, unknown> = {
        visibility: (await readElectron()).visibility,
      };
      current = (await call("macos_observe", { app: electronPid }))
        .data as unknown as Observation;
      occluded.webTree = hasWebTree(current);
      occluded.axQuality = current.axQuality;
      check(
        "electron occluded: web tree still present",
        hasWebTree(current),
        occluded,
      );
      const occludedIncrement = find(current, "AXButton", "Increment");
      const counterBefore = (await readElectron()).counter;
      if (occludedIncrement)
        await call("macos_click", {
          observationId: current.observationId,
          elementId: occludedIncrement.elementId,
        });
      const occludedCount = await until(
        readElectron,
        (value) => value.counter > counterBefore,
        3000,
      );
      measureOccluded("electron occluded: AX click", Boolean(occludedCount), {
        before: counterBefore,
        after: (await readElectron()).counter,
      });
      current = (await call("macos_observe", { app: electronPid }))
        .data as unknown as Observation;
      const occludedField = (current.elements ?? []).find(
        (element) => element.role === "AXTextField",
      );
      if (occludedField?.bounds) {
        await call("macos_click", {
          observationId: current.observationId,
          ...centre(occludedField.bounds),
        });
        current = (await call("macos_observe", { app: electronPid }))
          .data as unknown as Observation;
        await call("macos_type_text", {
          observationId: current.observationId,
          text: " more",
        });
      }
      const occludedTyped = await until(
        readElectron,
        (value) => value.value === "hello marks more",
        3000,
      );
      measureOccluded(
        "electron occluded: typing",
        Boolean(occludedTyped),
        (await readElectron()).value,
      );
      const occludedMarks = await observeMarks(electronPid);
      await writeFile(
        resolve(dir, "marks-electron-occluded.png"),
        Buffer.from(occludedMarks.image?.data ?? "", "base64"),
      );
      const counterNow = (await readElectron()).counter;
      const counterLabel = (occludedMarks.observation.marks?.items ?? []).find(
        (mark) => mark.label?.startsWith("Count:"),
      );
      occluded.marks = {
        count: occludedMarks.observation.marks?.count,
        counterLabel: counterLabel?.label,
        counter: counterNow,
      };
      measureOccluded(
        "electron occluded: marks capture shows current pixels (counter label up to date)",
        counterLabel?.label === `Count: ${counterNow}`,
        occluded.marks,
      );
      const coverState = await readJSON<{ clicks: unknown[] }>(coverStatePath);
      check(
        "electron occluded: the cover window received no input",
        coverState.clicks.length === 0,
      );
      electronSummary.occluded = { ...occluded, findings: occludedFindings };
      await stopFixture(cover, popupApp);
      if (vmDesk) {
        const moved = await call("macos_agent_desk", {
          action: "move",
          app: electronPid,
        });
        const deskMarks = await observeMarks(electronPid);
        const button = deskMarks.observation.marks?.items.find(
          (mark) => mark.label === "Increment",
        );
        const beforeDesk = (await readElectron()).counter;
        assert.ok(button, "Electron Increment mark on the Agent Desk");
        await call("macos_click", {
          observationId: deskMarks.observation.observationId,
          markId: button.id,
        });
        const afterDesk = await until(
          readElectron,
          (value) => value.counter === beforeDesk + 1,
          4000,
        );
        check(
          "electron on Agent Desk: captures and mark clicks reach the app",
          !!deskMarks.image && !!afterDesk,
          { moved: moved.data, before: beforeDesk, after: afterDesk?.counter },
        );
        electronSummary.agentDesk = {
          moved: moved.data,
          marks: deskMarks.observation.marks?.count,
          before: beforeDesk,
          after: afterDesk?.counter,
        };
        await call("macos_agent_desk", { action: "release", app: electronPid });
      } else {
        unverified.push({
          step: "electron on the Agent Desk",
          reason:
            "Virtual-display attachment is exercised only in explicit VM foreground runs; it can rearrange a physical user's windows.",
        });
      }
      await stopFixture(electronApp, electron.app);
    }
  }

  // ---- J. Privacy, focus, window order ---------------------------------------------------------
  assertBehindUser("end of suite", [board.pid]);
  const sockets = lsof(workerPid);
  check("worker opened no internet sockets", sockets === "", sockets);
  const focus = assertUserFocusKept(focusAtStart, "marks suite");
  summary.focus = { start: focusAtStart, ...focus };
  status = checks.every((item) => item.passed) ? "passed" : "failed";
} catch (error) {
  if (status !== "blocked") {
    status = "failed";
    checks.push({
      name: "suite completed",
      passed: false,
      detail: String(error),
    });
    console.error(error);
  }
} finally {
  quitFixtures();
  await Bun.sleep(500);
  if (vmDesk)
    await call("macos_agent_desk", { action: "disable" }).catch(() => {});
  const leftovers = [
    ...fixtureBinaries,
    ...("blocked" in electron ? [] : [`${electron.app}/Contents/MacOS/`]),
  ]
    .map((binary) =>
      spawnSync("pgrep", ["-f", binary], { encoding: "utf8" }).stdout.trim(),
    )
    .filter(Boolean);
  checks.push({
    name: "every fixture process quit",
    passed: leftovers.length === 0,
    ...(leftovers.length ? { detail: leftovers } : {}),
  });
  const seen = await watch.stop();
  await writeFile(
    resolve(dir, "prompt-watch.json"),
    `${JSON.stringify(seen, null, 2)}\n`,
  );
  checks.push(
    {
      name: "the screen watcher ran for the whole suite",
      passed: seen.started,
    },
    {
      name: "no permission, security or Gatekeeper window appeared (system agents from ProtectedSystemUI)",
      passed: seen.prompts.length === 0,
      ...(seen.prompts.length ? { detail: seen.prompts } : {}),
    },
    {
      name: "no worker setup window appeared",
      passed: seen.setupWindows.length === 0,
      ...(seen.setupWindows.length ? { detail: seen.setupWindows } : {}),
    },
  );
  if (
    status === "passed" &&
    (leftovers.length ||
      !seen.started ||
      seen.prompts.length ||
      seen.setupWindows.length)
  )
    status = "failed";
  summary.windowOrder = {
    rule: "no fixture window overlaps a window of the user's frontmost app that sits behind it, and no fixture is frontmost (on-screen list, normal level)",
    checks: windowOrderChecks.length,
    violations: windowOrderChecks.filter((item) => (item.ahead as number) > 0)
      .length,
  };
  await client.close().catch(() => {});
  const worker = await stopWorker().catch((error) => ({
    stopped: false,
    error: String(error),
  }));
  checks.push({
    name: "the suite's worker stopped and its socket was removed",
    passed: worker.stopped,
    detail: worker,
  });
  if (!worker.stopped && status === "passed") status = "failed";
  const passed = checks.filter((item) => item.passed).length;
  const failed = checks.length - passed;
  const result = {
    suite: "marks",
    status,
    blockedReason,
    passed,
    failed,
    checks,
    unverified,
    windowOrderChecks,
    readRetries,
    summary,
    records,
    finishedAt: new Date().toISOString(),
  };
  await writeFile(resolve(dir, "result.json"), JSON.stringify(result, null, 2));
  const detection = summary.detection as
    | { accuracy?: number; controls?: number; marked?: number }
    | undefined;
  const clicks = summary.clicks as
    | { accuracy?: number; clickable?: number }
    | undefined;
  await writeFile(
    resolve(dir, "summary.md"),
    [
      `# marks suite ${stamp}`,
      "",
      `status: ${status}${blockedReason ? ` (${blockedReason})` : ""}; ${passed} passed, ${failed} failed`,
      "",
      `detection: ${detection?.marked}/${detection?.controls} drawn controls marked exactly once (${detection?.accuracy})`,
      `clicks: ${clicks?.clickable}/${detection?.controls} clicked through their mark (${clicks?.accuracy})`,
      `mark accuracy: ${JSON.stringify(summary.markAccuracy)}`,
      `payload: ${JSON.stringify(summary.payload)}`,
      "",
      ...checks.map(
        (item) => `- ${item.passed ? "PASS" : "FAIL"} ${item.name}`,
      ),
      "",
      ...unverified.map((item) => `- UNVERIFIED ${item.step}: ${item.reason}`),
    ].join("\n"),
  );
  console.log(`${status}: ${passed} passed, ${failed} failed → ${dir}`);
  process.exit(status === "passed" ? 0 : status === "blocked" ? 2 : 1);
}
