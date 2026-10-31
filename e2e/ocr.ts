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
import { productLaunch } from "../scripts/product-entrypoints.js";
import {
  assertUserFocusKept,
  type BackgroundApp,
  frontmostApp,
} from "./focus-guard.js";
import { phase1 } from "./ocr-phase-01.js";
import { phase2 } from "./ocr-phase-02.js";
import { phase3 } from "./ocr-phase-03.js";
import { phase4 } from "./ocr-phase-04.js";
import { socketPath } from "./socket-dir.js";
import { stageTestWorker } from "./test-worker.js";

export const root = resolve(import.meta.dir, "..");
export const stamp = new Date().toISOString().replace(/[:.]/g, "-");
export const dir = resolve(root, `artifacts/ocr-${stamp}`);
export const fixtureApp = resolve(
  root,
  "build/macOS Computer Use OCR Fixture.app",
);
export const caches = resolve(homedir(), "Library/Caches/macos-computer-use");
export const socket = socketPath();
await mkdir(resolve(fixtureApp, "Contents/MacOS"), { recursive: true });
await mkdir(dir, { recursive: true });
await mkdir(caches, { recursive: true, mode: 0o700 });
await writeFile(
  resolve(fixtureApp, "Contents/Info.plist"),
  `<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>dev.novnski.macos-computer-use.fixture.ocr</string><key>CFBundleName</key><string>macOS Computer Use OCR Fixture</string><key>CFBundleExecutable</key><string>macos-computer-use-ocr-fixture</string><key>CFBundlePackageType</key><string>APPL</string></dict></plist>`,
);
export const compiled = spawnSync(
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
export const workerApp = await stageTestWorker(root);
process.env.MACOS_COMPUTER_USE_SOCKET_PATH = socket;
process.env.MACOS_COMPUTER_USE_WORKER_MODE = "daemon";
export const { NativeWorker } = await import("../src/native.js");
export const control = new NativeWorker();
export const client = new Client({ name: "ocr-e2e", version: "1" });
await client.connect(
  new StdioClientTransport({
    ...productLaunch(root, "mcp", process.env as Record<string, string>),
    stderr: "pipe",
  }),
);

export type Box = { x: number; y: number; width: number; height: number };
export type Line = {
  id: string;
  text: string;
  confidence: number;
  bounds: Box;
  words?: { id: string; text: string; bounds: Box }[];
};
export type Ocr = {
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
export type TextRead = {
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
export type FixtureState = {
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

export const records: Record<string, unknown>[] = [];
export const checks: { name: string; passed: boolean; detail?: unknown }[] = [];
export function check(name: string, passed: boolean, detail?: unknown) {
  checks.push({ name, passed, ...(detail === undefined ? {} : { detail }) });
  if (!passed) console.error(`FAIL ${name}: ${JSON.stringify(detail)}`);
  return passed;
}
// Paired reads refuse when the app, window, AX state or input changed during capture. On a
// shared desktop that happens; re-reading is safe (reads are never actions) and is recorded.
export const readRetries: { name: string; code: string }[] = [];
export const transient = ["observation_changed", "observation_incomplete"];
export async function call(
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
    assert.ok(Date.now() < deadline, `Timed out: ${JSON.stringify(value)}`);
    await Bun.sleep(50);
  }
}
export const readState = async (path: string) =>
  JSON.parse(await readFile(path, "utf8")) as FixtureState;
export const command = (path: string, value: string) =>
  writeFile(`${path}.cmd`, value);
export const normalize = (value: string) => value.replace(/\s+/g, " ").trim();
export const centre = (box: Box) => ({
  x: box.x + box.width / 2,
  y: box.y + box.height / 2,
});
export function similarity(a: string, b: string) {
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
export function accuracy(ocr: Ocr, items: NonNullable<FixtureState["items"]>) {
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
export const median = (values: number[]) =>
  [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)];

export const fixtureStatePath = resolve(dir, "fixture.json");
export const blockerStatePath = resolve(dir, "blocker.json");
export const launched: BackgroundApp[] = [];
export let status: "passed" | "failed" | "blocked" = "failed";
export let blockedReason: string | undefined;
export const summary: Record<string, unknown> = {};
// This suite never activates an app; the user's frontmost app is checked again at the end.
export const focusAtStart = frontmostApp();
try {
  let {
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
  } = await phase1({
    call,
    summary,
    workerApp,
    get status() {
      return status;
    },
    set status(value) {
      status = value;
    },
    get blockedReason() {
      return blockedReason;
    },
    set blockedReason(value) {
      blockedReason = value;
    },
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
  });
  await phase2({
    summary,
    major,
    structure,
    fellBack,
    check,
    normalize,
    similarity,
    item,
    client,
    app,
    ocr,
    dir,
    call,
    accuracy,
    items,
    centre,
    refused,
  });
  const { clicksBeforeMove } = await phase3({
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
    get fixture() {
      return fixture;
    },
    set fixture(value) {
      fixture = value;
    },
    until,
    centre,
    command,
  });
  await phase4({
    call,
    app,
    get fixture() {
      return fixture;
    },
    set fixture(value) {
      fixture = value;
    },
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
    get status() {
      return status;
    },
    set status(value) {
      status = value;
    },
    checks,
  });
} catch (error) {
  if (String(error).includes("screen_recording_consent_required")) {
    // macOS is waiting for the user to re-confirm Screen Recording: not a result either way.
    status = "blocked";
    blockedReason =
      "macOS Screen Recording confirmation is pending (screen_recording_consent_required); only the user can answer it.";
  } else if ((status as "passed" | "failed" | "blocked") !== "blocked") {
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
    passed: (status as "passed" | "failed" | "blocked") === "passed",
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
  process.exit(
    (status as "passed" | "failed" | "blocked") === "passed"
      ? 0
      : (status as "passed" | "failed" | "blocked") === "blocked"
        ? 2
        : 1,
  );
}
