// check-chrome-launches: no launch; builds/copies Electron only. marks-electron-scenario.ts owns the flagged launch.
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
import { productLaunch } from "../scripts/product-entrypoints.js";
import { queryWorker } from "../src/native.js";
import { buildElectronFixture } from "./electron-fixture.js";
import { type BackgroundApp, frontmostApp } from "./focus-guard.js";
import { buildFixture } from "./native-fixture.js";
import { startPromptWatch } from "./prompt-watch.js";
import { signForTests } from "./sign.js";
import { socketPath } from "./socket-dir.js";
import {
  endFixturesOnExit,
  removeStoppedSocket,
  stageTestWorker,
  waitForConsentSettled,
} from "./test-worker.js";

export const root = resolve(import.meta.dir, "..");
export const stamp = new Date().toISOString().replace(/[:.]/g, "-");
export const dir = resolve(root, `artifacts/marks-${stamp}`);
// The daemon socket lives in this run's private short directory (e2e/socket-dir.ts), never in the
// user's ~/Library/Caches; its exit handler ends a worker still serving it on every exit path.
export const socket = socketPath("marks.sock");
await mkdir(dir, { recursive: true });

export type Box = { x: number; y: number; width: number; height: number };
export type Mark = {
  id: string;
  kind: string;
  label?: string;
  near?: string;
  bounds: Box;
  sources: string[];
  elementId?: string;
};
export type Marks = {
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
export type Quality = {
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
export type Distraction = {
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
export type Element = {
  elementId: string;
  role: string;
  title: string;
  value: string;
  description: string;
  bounds?: Box;
};
export type Observation = {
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
export type Control = { key: string; kind: string; text: string; rect: Box };
export type BoardState = {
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
export async function bundle(
  name: string,
  bundleId: string,
  executable: string,
) {
  const app = resolve(root, `build/${name}.app`);
  await mkdir(resolve(app, "Contents/MacOS"), { recursive: true });
  await writeFile(
    resolve(app, "Contents/Info.plist"),
    `<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>${bundleId}</string><key>CFBundleName</key><string>${name}</string><key>CFBundleExecutable</key><string>${executable}</string><key>CFBundlePackageType</key><string>APPL</string></dict></plist>`,
  );
  return app;
}
export const boardApp = await bundle(
  "macOS Computer Use Marks Fixture",
  "dev.novnski.macos-computer-use.fixture.marks",
  "marks-fixture",
);
export const popupApp = await bundle(
  "macOS Computer Use Marks Popup",
  "dev.novnski.macos-computer-use.fixture.marks-popup",
  "marks-fixture",
);
export const fixtureSources = resolve(root, "build/marks-fixture-src");
await mkdir(fixtureSources, { recursive: true });
await copyFile(
  resolve(root, "e2e/MarksFixture.swift"),
  resolve(fixtureSources, "main.swift"),
);
export const compiled = spawnSync(
  "xcrun",
  [
    "swiftc",
    "-swift-version",
    "5",
    "-framework",
    "AppKit",
    resolve(fixtureSources, "main.swift"),
    "e2e/MarksBoard.swift",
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
export const appKitFixture = await buildFixture(root);
signForTests(appKitFixture);
export const electron = await buildElectronFixture(root);

export const workerApp = await stageTestWorker(root);
process.env.MACOS_COMPUTER_USE_SOCKET_PATH = socket;
process.env.MACOS_COMPUTER_USE_WORKER_MODE = "daemon";
export const client = new Client({ name: "marks-e2e", version: "1" });
await client.connect(
  new StdioClientTransport({
    ...productLaunch(root, "mcp", process.env as Record<string, string>),
    stderr: "pipe",
  }),
);

// ---- Helpers ---------------------------------------------------------------------------------
export const records: Record<string, unknown>[] = [];
export const checks: { name: string; passed: boolean; detail?: unknown }[] = [];
export function check(name: string, passed: boolean, detail?: unknown) {
  checks.push({ name, passed, ...(detail === undefined ? {} : { detail }) });
  if (!passed) console.error(`FAIL ${name}: ${JSON.stringify(detail)}`);
  return passed;
}
export const readRetries: { name: string; code: string }[] = [];
export const transient = ["observation_changed", "observation_incomplete"];
export type CallResult = {
  data: Record<string, unknown>;
  error?: { code: string; message: string };
  text: string;
  image?: { data: string; mimeType: string };
  elapsedMs: number;
  bytes: { content: number; text: number; image: number; structured: number };
};
export async function call(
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
  // Image tools answer in content only: their metadata is the JSON text block, which carries the
  // same {ok, data} envelope as a structured result, so its data is unwrapped the same way.
  let parsed: Record<string, unknown> = {};
  if (!output)
    try {
      const envelope = JSON.parse(text) as Record<string, unknown>;
      parsed =
        typeof envelope.ok === "boolean" &&
        envelope.data !== null &&
        typeof envelope.data === "object"
          ? (envelope.data as Record<string, unknown>)
          : envelope;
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
export async function refused(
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
export async function until<T>(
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
export const readJSON = async <T>(path: string) =>
  JSON.parse(await readFile(path, "utf8")) as T;
export const command = (path: string, value: string) =>
  writeFile(`${path}.cmd`, value);
export const centre = (b: Box) => ({
  x: b.x + b.width / 2,
  y: b.y + b.height / 2,
});
export const inside = (b: Box, p: { x: number; y: number }, slack = 1) =>
  p.x >= b.x - slack &&
  p.x <= b.x + b.width + slack &&
  p.y >= b.y - slack &&
  p.y <= b.y + b.height + slack;
export const tokens = (bytes: CallResult["bytes"], image?: Marks["capture"]) =>
  Math.round(bytes.text / 4) +
  (image ? Math.round((image.imageWidth * image.imageHeight) / 750) : 0);
export const lsof = (pid: number) =>
  spawnSync("lsof", ["-nP", "-a", "-i", "-p", String(pid)], {
    encoding: "utf8",
  }).stdout.trim();

export const launched: BackgroundApp[] = [];
// Every exit path quits the fixtures: normal end (finally), errors, and the suite being interrupted.
export const fixtureBinaries = [boardApp, popupApp].map(
  (path) => `${path}/Contents/MacOS/`,
);
export function fixtureProcesses(app: string) {
  const prefix = `${app}/Contents/`;
  return spawnSync("ps", ["-axo", "pid=,command="], { encoding: "utf8" })
    .stdout.split("\n")
    .flatMap((line) => {
      const match = line.match(/^\s*(\d+)\s+(.*)$/);
      return match?.[2].startsWith(prefix) ? [Number(match[1])] : [];
    });
}
export function signalFixture(app: string, signal: "SIGTERM" | "SIGKILL") {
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
export async function stopFixture(instance: BackgroundApp, app: string) {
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
export function quitFixtures(signal: "SIGTERM" | "SIGKILL" = "SIGTERM") {
  // Exact executable prefixes exclude diagnostic commands that merely mention these paths.
  for (const app of [
    boardApp,
    popupApp,
    appKitFixture,
    ...("blocked" in electron ? [] : [electron.app]),
  ])
    signalFixture(app, signal);
}
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const)
  process.on(signal, () => {
    quitFixtures();
    process.exit(130);
  });
process.on("exit", () => quitFixtures());
// Also anything this checkout's build folder started (a second fixture instance included).
endFixturesOnExit(resolve(root, "build"));
/**
 * The suite started this daemon worker, so it stops it: on success, failure and exceptions here, and
 * through socket-dir's exit handler on signals. Never while a Screen Recording confirmation it
 * raised may still be on screen (macOS would drop the user's answer).
 */
export async function stopWorker(): Promise<{
  stopped: boolean;
  waitedMs?: number;
}> {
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
export type WindowOrder = {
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
export const orderTool = resolve(boardApp, "Contents/MacOS/marks-fixture");
export const windowOrderChecks: Record<string, unknown>[] = [];
export const readWindowOrder = () =>
  JSON.parse(
    spawnSync(orderTool, ["--window-order"], { encoding: "utf8" }).stdout,
  ) as WindowOrder;
export const intersects = (a: Box, b: Box) =>
  a.x < b.x + b.width &&
  b.x < a.x + a.width &&
  a.y < b.y + b.height &&
  b.y < a.y + a.height;
/** Share of a window hidden by windows in front of it (20 × 20 grid). */
export function coverage(order: WindowOrder, windowId: number) {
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
export function assertBehindUser(label: string, pids: number[]) {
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
export const placed = async (path: string, label: string) =>
  until(
    () => readJSON<{ placements?: { window: string }[] }>(path),
    (value) => (value.placements ?? []).some((item) => item.window === label),
    5000,
  );
export const summary: Record<string, unknown> = {};
export const unverified: { step: string; reason: string }[] = [];
export const focusAtStart = frontmostApp();
// Proof that the run showed the user no permission, security or Gatekeeper window and no worker
// setup window (e2e/prompt-watch.ts); started before any fixture launches.
export const watch = await startPromptWatch(root, [
  "dev.novnski.macos-computer-use.worker",
]);
export const boardStatePath = resolve(dir, "board.json");
export const readBoard = () => readJSON<BoardState>(boardStatePath);

export async function observeMarks(
  app: string,
  extra: Record<string, unknown> = {},
) {
  const outcome = await call("macos_observe", { app, marks: true, ...extra });
  return { ...outcome, observation: outcome.data as unknown as Observation };
}
export async function clickCount() {
  return (await readBoard()).clicks.length;
}
export const state = { vmDesk: false };
