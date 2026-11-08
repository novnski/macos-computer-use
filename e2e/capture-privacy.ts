import { capturephase1 } from "./capture-privacy-capturephase-01.js";
import { capturephase2 } from "./capture-privacy-capturephase-02.js";
import { scenario14 } from "./capture-privacy-case-14-a-sheet-is-captured-by-its-own-window-id.js";
import {
  domain,
  fixturePrefix,
  fraction,
  inset,
  intersect,
  near,
  sleep,
  toPixels,
} from "./capture-privacy-support.js";

export {
  domain,
  fixturePrefix,
  fraction,
  inset,
  intersect,
  near,
  sleep,
  toPixels,
};

import type {
  Box,
  Check,
  Json,
  Measure,
  Result,
  Role,
} from "./capture-privacy-support.js";

export type { Box, Check, Json, Measure, Result, Role };

// Capture privacy E2E (docs/features/capture-privacy.md): secure-field redaction in every capture
// path, the never-capture list, and whole-display captures that omit explicitly blocked apps' windows.
// Fixtures (e2e/CapturePrivacyFixture.swift) are solid-colour windows: green (granted, with a secure
// field), magenta (explicitly blocked by the user, over the green one) and blue (granted but on the test
// never-capture list). Pixels are checked with e2e/PixelProbe.swift. A display image is saved only
// after its window list was checked to contain fixture windows alone.
// Run: bun run build && "$HOME/Library/Application Support/macos-computer-use/e2e-lock.sh" bun e2e/capture-privacy.ts
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { productLaunch } from "../scripts/product-entrypoints.js";
import { queryWorker } from "../src/native.js";
import {
  type BackgroundApp,
  frontmostApp,
  launchInBackground,
} from "./focus-guard.js";
import { signForTests } from "./sign.js";
import { socketPath } from "./socket-dir.js";
import { removeStoppedSocket, stageTestWorker } from "./test-worker.js";

export const root = resolve(import.meta.dir, "..");
export const stamp = new Date().toISOString().replace(/[:.]/g, "-");
export const dir = resolve(root, `artifacts/capture-privacy-${stamp}`);
await mkdir(dir, { recursive: true });
export const env = {
  ...process.env,
  MACOS_COMPUTER_USE_APP_PATH: await stageTestWorker(root),
  MACOS_COMPUTER_USE_SOCKET_PATH: socketPath(),
  MACOS_COMPUTER_USE_WORKER_MODE: "daemon",
} as Record<string, string>;

export const userFront = frontmostApp();

// biome-ignore lint/suspicious/noExplicitAny: tool results are dynamic JSON read by assertions.

export const checks: Check[] = [];
export const measurements: Record<string, unknown> = {};
export function check(name: string, ok: boolean, details?: unknown) {
  checks.push({ name, ok, details, at: new Date().toISOString() });
  process.stdout.write(`${ok ? "pass" : "FAIL"} ${name}\n`);
}
export async function step(name: string, body: () => Promise<void>) {
  try {
    await body();
  } catch (error) {
    check(`${name} (threw)`, false, {
      error: error instanceof Error ? error.stack : String(error),
    });
  }
}

// Fixtures: one binary in three bundles; the bundle ID's last component is the role.
export const fixtureDir = resolve(root, "build/capture-privacy-fixtures");
await rm(fixtureDir, { recursive: true, force: true });
await mkdir(fixtureDir, { recursive: true });
export const binary = resolve(fixtureDir, "capture-privacy-fixture");
execFileSync(
  "xcrun",
  [
    "swiftc",
    "-swift-version",
    "5",
    "-framework",
    "AppKit",
    "e2e/CapturePrivacyFixture.swift",
    "-o",
    binary,
  ],
  { cwd: root, stdio: "inherit" },
);
export const probeBinary = resolve(fixtureDir, "PixelProbe");
execFileSync(
  "xcrun",
  ["swiftc", "-swift-version", "5", "e2e/PixelProbe.swift", "-o", probeBinary],
  { cwd: root, stdio: "inherit" },
);
signForTests(probeBinary);
export const roles = {
  granted: { id: `${fixturePrefix}.capture-granted`, name: "Capture Granted" },
  sensitive: {
    id: `${fixturePrefix}.capture-sensitive`,
    name: "Capture Sensitive",
  },
  denied: {
    id: "dev.novnski.macos-computer-use.consent.capture-denied",
    name: "Capture Denied",
    extra:
      "<key>LSApplicationCategoryType</key><string>public.app-category.finance</string>",
  },
} as const;

export const statePath = (role: Role) => resolve(dir, `fixture-${role}.json`);
export async function fixtureState(role: Role) {
  return JSON.parse(await readFile(statePath(role), "utf8")) as {
    pid: number;
    windowNumber: number;
    frame: number[];
  };
}
export const bundles: Record<string, string> = {};
for (const [role, spec] of Object.entries(roles)) {
  const app = resolve(fixtureDir, `${spec.name}.app`);
  await mkdir(resolve(app, "Contents/MacOS"), { recursive: true });
  await writeFile(
    resolve(app, "Contents/Info.plist"),
    `<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>${spec.id}</string><key>CFBundleName</key><string>${spec.name}</string><key>CFBundleExecutable</key><string>capture-privacy-fixture</string><key>CFBundlePackageType</key><string>APPL</string><key>NSHighResolutionCapable</key><true/>${"extra" in spec ? spec.extra : ""}</dict></plist>`,
  );
  execFileSync("cp", [
    binary,
    resolve(app, "Contents/MacOS/capture-privacy-fixture"),
  ]);
  signForTests(app);
  bundles[role] = app;
}

// The test worker's own consent domain: saved, the sensitive fixture put on the never-capture list,
// restored at the end. The user's domain is never touched.
export const savedDomain = resolve(dir, "e2e-domain-before.plist");
export let hadDomain = true;
try {
  execFileSync("defaults", ["export", domain, savedDomain], { stdio: "pipe" });
} catch {
  hadDomain = false;
}
export function readDomain(): Record<string, Json> {
  if (!hadDomain) return {};
  try {
    return JSON.parse(
      execFileSync("plutil", ["-convert", "json", "-o", "-", savedDomain], {
        encoding: "utf8",
      }),
    );
  } catch {
    return {};
  }
}
/** Capture exclusions and explicit user blocks, in the test domain only. */
export async function writeTestDomain(keys: string[], blockDenied: boolean) {
  const values = readDomain();
  // Retired approval keys must have no effect. Explicit Blocked Apps is independent.
  values.ConsentEnforced = true;
  values.InterfaceSettings = {
    ...(values.InterfaceSettings ?? {}),
    blockedApps: blockDenied
      ? [{ key: roles.denied.id, name: roles.denied.name }]
      : [],
  };
  const apps = { ...(values.ConsentApps ?? {}) } as Record<string, Json>;
  for (const key of keys)
    apps[key] = { ...(apps[key] ?? {}), neverCapture: true, name: key };
  values.ConsentApps = apps;
  const json = resolve(dir, "e2e-domain-test.json");
  const plist = resolve(dir, "e2e-domain-test.plist");
  await writeFile(json, JSON.stringify(values));
  execFileSync("plutil", ["-convert", "xml1", "-o", plist, json]);
  execFileSync("defaults", ["import", domain, plist]);
  if (existsSync(env.MACOS_COMPUTER_USE_SOCKET_PATH)) {
    // Settings refresh asynchronously; prove the requested block state reached the worker.
    for (let attempt = 0; attempt < 16; attempt++) {
      const feedback = await queryWorker(
        "feedback",
        env.MACOS_COMPUTER_USE_SOCKET_PATH,
      );
      const blocked = ((feedback.settings as Json)?.blockedApps ??
        []) as Json[];
      if (blocked.some((app) => app.key === roles.denied.id) === blockDenied)
        return;
      await sleep(200);
    }
    throw new Error("The fixture blocklist did not reach the worker");
  }
}
export function restoreDomain() {
  try {
    if (hadDomain) execFileSync("defaults", ["import", domain, savedDomain]);
    else execFileSync("defaults", ["delete", domain], { stdio: "pipe" });
  } catch {}
}
// Explicitly block the magenta fixture first; a later step removes that user preference.
await writeTestDomain([roles.sensitive.id], true);
// Display captures are always narrowed to fixtures, so no image can show the user's windows. The
// worker's own bundle is listed to show it is still left out.
export const fixtureApps = [
  `${fixturePrefix}.capture-granted`,
  `${fixturePrefix}.capture-sensitive`,
  "dev.novnski.macos-computer-use.consent.capture-denied",
  "dev.novnski.macos-computer-use.worker",
];

export const apps: Partial<Record<Role, BackgroundApp>> = {};
for (const role of ["granted", "denied", "sensitive"] as Role[]) {
  await rm(statePath(role), { force: true });
  apps[role] = await launchInBackground(
    bundles[role] as string,
    role === "granted"
      ? [statePath(role)]
      : [statePath(role), statePath("granted")],
    async () =>
      existsSync(statePath(role)) ? (await fixtureState(role)).pid : undefined,
  );
}
await sleep(800);

export const client = new Client({ name: "capture-privacy-e2e", version: "1" });
await client.connect(
  new StdioClientTransport({
    ...productLaunch(root, "mcp", env),
    stderr: "pipe",
  }),
);

export async function call(tool: string, args: Record<string, unknown> = {}) {
  const started = Date.now();
  const result = await client.callTool(
    { name: tool, arguments: args },
    { timeout: 120000 },
  );
  const content = result.content as {
    type: string;
    text?: string;
    data?: string;
    mimeType?: string;
  }[];
  const texts = content
    .filter((item) => item.type === "text")
    .map((item) => item.text ?? "");
  const images = content
    .filter((item) => item.type === "image")
    .map((item) => ({ data: item.data ?? "", mimeType: item.mimeType ?? "" }));
  const structured = result.structuredContent as Json;
  let meta: Json = {};
  for (const text of texts) {
    try {
      const parsed = JSON.parse(text);
      if (parsed && typeof parsed === "object")
        meta = { ...meta, ...(parsed.data ?? parsed) };
    } catch {}
  }
  const error =
    structured?.error ??
    meta.error ??
    (result.isError
      ? { code: "tool_error", message: texts.join("\n") }
      : undefined);
  return {
    ok: !result.isError,
    data: structured?.data ?? meta,
    error,
    texts,
    images,
    links: content.filter((item) => item.type === "resource_link"),
    meta,
    ms: Date.now() - started,
  } as Result;
}
export let saved = 0;
export async function saveImage(
  name: string,
  image: { data: string; mimeType: string },
) {
  const path = resolve(
    dir,
    `${String(++saved).padStart(2, "0")}-${name}.${image.mimeType === "image/jpeg" ? "jpg" : "png"}`,
  );
  await writeFile(path, Buffer.from(image.data, "base64"));
  return path;
}
export const colors = {
  fill: [120, 120, 120, 14],
  background: [40, 40, 44, 14],
  green: [0, 176, 79, 45],
  magenta: [255, 0, 255, 70],
  blue: [26, 51, 242, 60],
};

export async function probe(
  path: string,
  regions: (Box & { name: string })[],
  time?: number,
) {
  const queries = resolve(dir, `probe-${++saved}.json`);
  await writeFile(queries, JSON.stringify({ classes: colors, regions }));
  const output = execFileSync(
    probeBinary,
    [path, queries, ...(time === undefined ? [] : ["--time", String(time)])],
    { encoding: "utf8" },
  );
  return JSON.parse(output) as {
    width: number;
    height: number;
    whole: Measure;
    regions: Measure[];
  };
}

/** A screen-point box mapped into an image whose top-left is `origin` at `perPoint` px/pt. */

export const records: Record<string, unknown> = {};
export let secretBox: Box | undefined;
export let plainBox: Box | undefined;
export let windowBox: Box | undefined;
export let windowId: number | undefined;
try {
  let { displayId } = await capturephase1({
    step,
    call,
    roles,
    check,
    get secretBox() {
      return secretBox;
    },
    set secretBox(value) {
      secretBox = value;
    },
    get plainBox() {
      return plainBox;
    },
    set plainBox(value) {
      plainBox = value;
    },
    get windowId() {
      return windowId;
    },
    set windowId(value) {
      windowId = value;
    },
    get windowBox() {
      return windowBox;
    },
    set windowBox(value) {
      windowBox = value;
    },
    records,
    saveImage,
    probe,
    measurements,
    dir,
    fixtureApps,
    fixtureState,
  });
  await step("a sheet is captured by its own window ID", () =>
    scenario14({
      call,
      check,
      sleep,
      saveImage,
      probe,
      inset,
      toPixels,
      fraction,
      near,
      records,
      fixturePrefix,
      fixtureDir,
      binary,
      dir,
    }),
  );
  await capturephase2({
    step,
    get displayId() {
      return displayId;
    },
    set displayId(value) {
      displayId = value;
    },
    get secretBox() {
      return secretBox;
    },
    set secretBox(value) {
      secretBox = value;
    },
    call,
    fixtureApps,
    check,
    saveImage,
    probe,
    get windowId() {
      return windowId;
    },
    set windowId(value) {
      windowId = value;
    },
    roles,
    writeTestDomain,
    get windowBox() {
      return windowBox;
    },
    set windowBox(value) {
      windowBox = value;
    },
    dir,
    records,
    userFront,
  });
} finally {
  await client.close().catch(() => {});
  const socket = env.MACOS_COMPUTER_USE_SOCKET_PATH as string;
  await queryWorker("shutdown_if_idle", socket).catch(() => {});
  await removeStoppedSocket(
    socket,
    () => queryWorker("permissions", socket),
    5000,
  ).catch(() => false);
  for (const app of Object.values(apps)) app?.kill();
  restoreDomain();
  const failed = checks.filter((item) => !item.ok);
  const summary = {
    outcome: failed.length === 0 ? "passed" : "failed",
    passed: checks.length - failed.length,
    failed: failed.length,
    measurements,
    records,
    checks,
  };
  await writeFile(
    resolve(dir, "result.json"),
    JSON.stringify(summary, null, 2),
  );
  process.stdout.write(
    `${JSON.stringify({ outcome: summary.outcome, passed: summary.passed, failed: summary.failed, dir })}\n`,
  );
  process.exitCode = failed.length === 0 ? 0 : 1;
}
