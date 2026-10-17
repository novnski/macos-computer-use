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
import { pathToFileURL } from "node:url";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { queryWorker } from "../src/native.js";
import {
  assertUserFocusKept,
  type BackgroundApp,
  frontmostApp,
  launchInBackground,
} from "./focus-guard.js";
import { signForTests } from "./sign.js";
import { socketPath } from "./socket-dir.js";
import { removeStoppedSocket, stageTestWorker } from "./test-worker.js";

const root = resolve(import.meta.dir, "..");
const stamp = new Date().toISOString().replace(/[:.]/g, "-");
const dir = resolve(root, `artifacts/capture-privacy-${stamp}`);
await mkdir(dir, { recursive: true });
const env = {
  ...process.env,
  MACOS_COMPUTER_USE_APP_PATH: await stageTestWorker(root),
  MACOS_COMPUTER_USE_SOCKET_PATH: socketPath(),
  MACOS_COMPUTER_USE_WORKER_MODE: "daemon",
} as Record<string, string>;
const domain = "dev.novnski.macos-computer-use.worker.e2e";
const fixturePrefix = "dev.novnski.macos-computer-use.fixture";
const userFront = frontmostApp();

// biome-ignore lint/suspicious/noExplicitAny: tool results are dynamic JSON read by assertions.
type Json = any;
type Check = { name: string; ok: boolean; details?: unknown; at: string };
const checks: Check[] = [];
const measurements: Record<string, unknown> = {};
function check(name: string, ok: boolean, details?: unknown) {
  checks.push({ name, ok, details, at: new Date().toISOString() });
  process.stdout.write(`${ok ? "pass" : "FAIL"} ${name}\n`);
}
async function step(name: string, body: () => Promise<void>) {
  try {
    await body();
  } catch (error) {
    check(`${name} (threw)`, false, {
      error: error instanceof Error ? error.stack : String(error),
    });
  }
}
const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));
type Box = { x: number; y: number; width: number; height: number };
const inset = (box: Box, by: number): Box => ({
  x: box.x + by,
  y: box.y + by,
  width: Math.max(1, box.width - 2 * by),
  height: Math.max(1, box.height - 2 * by),
});
const intersect = (a: Box, b: Box): Box | undefined => {
  const x = Math.max(a.x, b.x);
  const y = Math.max(a.y, b.y);
  const right = Math.min(a.x + a.width, b.x + b.width);
  const bottom = Math.min(a.y + a.height, b.y + b.height);
  return right > x && bottom > y
    ? { x, y, width: right - x, height: bottom - y }
    : undefined;
};
const near = (a: number, b: number, tolerance: number) =>
  Math.abs(a - b) <= tolerance;

// Fixtures: one binary in three bundles; the bundle ID's last component is the role.
const fixtureDir = resolve(root, "build/capture-privacy-fixtures");
await rm(fixtureDir, { recursive: true, force: true });
await mkdir(fixtureDir, { recursive: true });
const binary = resolve(fixtureDir, "capture-privacy-fixture");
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
const probeBinary = resolve(fixtureDir, "PixelProbe");
execFileSync(
  "xcrun",
  ["swiftc", "-swift-version", "5", "e2e/PixelProbe.swift", "-o", probeBinary],
  { cwd: root, stdio: "inherit" },
);
signForTests(probeBinary);
const roles = {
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
type Role = keyof typeof roles;
const statePath = (role: Role) => resolve(dir, `fixture-${role}.json`);
async function fixtureState(role: Role) {
  return JSON.parse(await readFile(statePath(role), "utf8")) as {
    pid: number;
    windowNumber: number;
    frame: number[];
  };
}
const bundles: Record<string, string> = {};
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
const savedDomain = resolve(dir, "e2e-domain-before.plist");
let hadDomain = true;
try {
  execFileSync("defaults", ["export", domain, savedDomain], { stdio: "pipe" });
} catch {
  hadDomain = false;
}
function readDomain(): Record<string, Json> {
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
async function writeTestDomain(keys: string[], blockDenied: boolean) {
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
function restoreDomain() {
  try {
    if (hadDomain) execFileSync("defaults", ["import", domain, savedDomain]);
    else execFileSync("defaults", ["delete", domain], { stdio: "pipe" });
  } catch {}
}
// Explicitly block the magenta fixture first; a later step removes that user preference.
await writeTestDomain([roles.sensitive.id], true);
// Display captures are always narrowed to fixtures, so no image can show the user's windows. The
// worker's own bundle is listed to show it is still left out.
const fixtureApps = [
  `${fixturePrefix}.capture-granted`,
  `${fixturePrefix}.capture-sensitive`,
  "dev.novnski.macos-computer-use.consent.capture-denied",
  "dev.novnski.macos-computer-use.worker",
];

const apps: Partial<Record<Role, BackgroundApp>> = {};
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

const client = new Client({ name: "capture-privacy-e2e", version: "1" });
await client.connect(
  new StdioClientTransport({
    command: process.execPath,
    args: [resolve(root, "dist/server.js")],
    stderr: "pipe",
    env,
  }),
);
type Result = {
  ok: boolean;
  data: Json;
  error?: { code: string; message: string; details?: Json };
  texts: string[];
  images: { data: string; mimeType: string }[];
  links: Json[];
  meta: Json;
  ms: number;
};
async function call(tool: string, args: Record<string, unknown> = {}) {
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
let saved = 0;
async function saveImage(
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
const colors = {
  fill: [120, 120, 120, 14],
  background: [40, 40, 44, 14],
  green: [0, 176, 79, 45],
  magenta: [255, 0, 255, 70],
  blue: [26, 51, 242, 60],
};
type Measure = {
  pixels: number;
  mean: number[];
  min: number[];
  max: number[];
  counts: Record<string, number>;
  name?: string;
};
async function probe(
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
const fraction = (measure: Measure | undefined, name: string) =>
  measure && measure.pixels > 0
    ? (measure.counts[name] ?? 0) / measure.pixels
    : 0;
/** A screen-point box mapped into an image whose top-left is `origin` at `perPoint` px/pt. */
const toPixels = (
  box: Box,
  origin: { x: number; y: number },
  perPoint: number,
): Box => ({
  x: (box.x - origin.x) * perPoint,
  y: (box.y - origin.y) * perPoint,
  width: box.width * perPoint,
  height: box.height * perPoint,
});

const records: Record<string, unknown> = {};
let secretBox: Box | undefined;
let plainBox: Box | undefined;
let windowBox: Box | undefined;
let windowId: number | undefined;
try {
  await step("observe the granted fixture", async () => {
    const observed = await call("macos_observe", {
      app: roles.granted.id,
      format: "json",
    });
    check("granted fixture observes", observed.ok, observed.error);
    const elements = observed.data.elements as Json[];
    const secret = elements.find((element) => element.secure === true);
    const plain = elements.find(
      (element) =>
        element.role === "AXTextField" &&
        !element.secure &&
        String(element.value).includes("visible-text"),
    );
    secretBox = secret?.bounds;
    plainBox = plain?.bounds;
    const window = observed.data.windows?.[0];
    windowId = window?.windowId;
    windowBox = window && {
      x: window.bounds.X,
      y: window.bounds.Y,
      width: window.bounds.Width,
      height: window.bounds.Height,
    };
    check("the secure field is observed with bounds", !!secretBox, secret);
    check(
      "its value is redacted in the observation",
      secret?.value === "[REDACTED]",
    );
    records.fixture = { secretBox, plainBox, windowBox, windowId };
  });

  await step("window screenshot fills the secure field", async () => {
    const shot = await call("macos_screenshot", { app: roles.granted.id });
    check(
      "window screenshot succeeds",
      shot.ok && shot.images.length === 1,
      shot.error,
    );
    const meta = shot.meta;
    records.windowScreenshot = { ...meta, ms: shot.ms };
    check("redactions is 1", meta.redactions === 1, meta.redactions);
    check(
      "the scan was complete",
      meta.redaction?.complete === true && meta.redaction?.source === "scan",
      meta.redaction,
    );
    const region = meta.redactedRegions?.[0];
    check(
      "the redacted region is the field plus 2 pt",
      !!region &&
        !!secretBox &&
        near(region.x, secretBox.x - 2, 1.5) &&
        near(region.width, secretBox.width + 4, 1.5),
      { region, secretBox },
    );
    if (!shot.images[0] || !secretBox || !plainBox) return;
    const path = await saveImage("window", shot.images[0]);
    const origin = { x: meta.bounds.x, y: meta.bounds.y };
    const perPoint = meta.pixelsPerPoint;
    const pixels = await probe(path, [
      { name: "secret", ...inset(toPixels(secretBox, origin, perPoint), 3) },
      { name: "plain", ...inset(toPixels(plainBox, origin, perPoint), 3) },
    ]);
    check(
      "secure field pixels are the fill colour",
      fraction(pixels.regions[0], "fill") > 0.98,
      pixels.regions[0],
    );
    check(
      "the plain field still shows its text",
      fraction(pixels.regions[1], "fill") < 0.2 &&
        (pixels.regions[1]?.max[0] ?? 0) - (pixels.regions[1]?.min[0] ?? 0) >
          80,
      pixels.regions[1],
    );
    measurements.windowScreenshotMs = shot.ms;
    measurements.windowScanMs = meta.redaction?.ms;
  });

  await step(
    "paired capture fills from its validated observation",
    async () => {
      const paired = await call("macos_observe", {
        app: roles.granted.id,
        includeScreenshot: true,
        format: "json",
      });
      check("paired capture succeeds", paired.ok, paired.error);
      const shot = paired.data.screenshot;
      check(
        "paired capture reports redactions 1 from the observation",
        shot?.redactions === 1 && shot?.redaction?.source === "observation",
        shot && { redactions: shot.redactions, redaction: shot.redaction },
      );
      if (!paired.images[0] || !secretBox) return;
      const path = await saveImage("paired", paired.images[0]);
      const pixels = await probe(path, [
        {
          name: "secret",
          ...inset(
            toPixels(
              secretBox,
              { x: shot.bounds.x, y: shot.bounds.y },
              shot.pixelsPerPoint,
            ),
            3,
          ),
        },
      ]);
      check(
        "paired image: secure field is filled",
        fraction(pixels.regions[0], "fill") > 0.98,
        pixels.regions[0],
      );
    },
  );

  await step("zoom into the filled field", async () => {
    if (!secretBox || !plainBox) return;
    const zoom = await call("macos_zoom", { region: inset(secretBox, -6) });
    check("zoom succeeds", zoom.ok && zoom.images.length === 1, zoom.error);
    check(
      "zoom reports the field",
      zoom.meta.redactions === 1,
      zoom.meta.redactions,
    );
    if (zoom.images[0]) {
      const path = await saveImage("zoom-secret", zoom.images[0]);
      const perPoint = zoom.meta.pixelsPerPoint;
      const pixels = await probe(path, [
        {
          name: "inner",
          ...inset(toPixels(secretBox, zoom.meta.region, perPoint), 4),
        },
      ]);
      check(
        "zoomed pixels are the fill, never the field",
        fraction(pixels.regions[0], "fill") > 0.98,
        pixels.regions[0],
      );
    }
    const other = await call("macos_zoom", { region: plainBox });
    check(
      "zoom elsewhere reports no redaction",
      other.ok && other.meta.redactions === 0,
      other.meta.redactions,
    );
  });

  await step("OCR never reads the secure field", async () => {
    const read = await call("macos_read_text", { app: roles.granted.id });
    check("OCR succeeds", read.ok, read.error);
    const ocr = read.data.ocr;
    const text = (ocr?.lines ?? []).map((line: Json) => line.text).join("\n");
    records.ocr = { text, redactions: ocr?.redactions };
    check("ocr.redactions is 1", ocr?.redactions === 1, ocr?.redactions);
    check(
      "no OCR line contains the secret",
      !/hunter2|secret/i.test(text),
      text,
    );
    check("the plain field is still read", /visible|4417/i.test(text), text);
  });

  await step("cua screenshots are filled too", async () => {
    if (!secretBox || !windowBox) return;
    const cell = await call("js", {
      code: `let app = await cua.getApp(${JSON.stringify(roles.granted.id)}); const shot = await app.getScreenshot(); await nodeRepl.emitImage(shot);`,
      timeout_ms: 30000,
    });
    check(
      "cua getScreenshot succeeds",
      cell.ok && cell.images.length >= 1,
      cell.texts,
    );
    const image = cell.images[cell.images.length - 1];
    if (!image) return;
    const path = await saveImage("cua", image);
    const size = await probe(path, []);
    const perPoint = size.width / windowBox.width;
    const pixels = await probe(path, [
      { name: "secret", ...inset(toPixels(secretBox, windowBox, perPoint), 3) },
    ]);
    check(
      "cua image: secure field is filled",
      fraction(pixels.regions[0], "fill") > 0.98,
      pixels.regions[0],
    );
  });

  await step("never-capture app is refused on every capture path", async () => {
    const ax = await call("macos_observe", { app: roles.sensitive.id });
    check("its accessibility tree is still readable", ax.ok, ax.error);
    const expectExcluded = async (label: string, tool: string, args: Json) => {
      const result = await call(tool, args);
      check(
        `${label}: capture_excluded (user_list)`,
        !result.ok &&
          result.error?.code === "capture_excluded" &&
          result.error?.details?.reason === "user_list",
        result.error,
      );
    };
    await expectExcluded("screenshot", "macos_screenshot", {
      app: roles.sensitive.id,
    });
    await expectExcluded("paired capture", "macos_observe", {
      app: roles.sensitive.id,
      includeScreenshot: true,
    });
    await expectExcluded("OCR", "macos_read_text", { app: roles.sensitive.id });
    await expectExcluded("recording", "macos_record", {
      action: "start",
      app: roles.sensitive.id,
      directory: dir,
    });
    await expectExcluded("visual wait", "macos_wait", {
      app: roles.sensitive.id,
      conditions: [{ kind: "visualSettle", quietMs: 200 }],
      timeoutMs: 3000,
      observe: false,
    });
    const consent = await call("macos_consent", {
      classify: [
        roles.sensitive.id,
        roles.granted.id,
        "com.1password.1password",
        "com.apple.keychainaccess",
        "com.apple.Passwords",
      ],
    });
    const rows = (consent.data.classified ?? []) as Json[];
    const by = (id: string) =>
      rows.find((row) => row.bundleId === id || row.key === id);
    check(
      "macos_consent reports the never-capture list and its defaults",
      by(roles.sensitive.id)?.neverCaptureReason === "user_list" &&
        by(roles.granted.id)?.neverCapture === false &&
        by("com.1password.1password")?.neverCaptureReason ===
          "password_manager" &&
        by("com.apple.Passwords")?.neverCaptureReason === "password_manager" &&
        by("com.apple.keychainaccess")?.neverCaptureReason === "keychain" &&
        (consent.data.neverCapture?.apps ?? []).includes(roles.sensitive.id),
      {
        rows: rows.map((row) => [
          row.key,
          row.neverCapture,
          row.neverCaptureReason,
        ]),
        neverCapture: consent.data.neverCapture,
      },
    );
  });

  await step("an explicitly blocked app is refused", async () => {
    const denied = await call("macos_screenshot", { app: roles.denied.id });
    check(
      "blocked fixture screenshot: consent_denied / blocked_by_user",
      !denied.ok &&
        denied.error?.code === "consent_denied" &&
        denied.error?.details?.reason === "blocked_by_user",
      denied.error,
    );
  });

  let displayId: number | undefined;
  await step(
    "display capture omits explicitly blocked and excluded windows",
    async () => {
      if (!windowBox || !secretBox) return;
      const layout = await call("macos_layout");
      const displays = (layout.data.displays ?? []) as Json[];
      const center = {
        x: windowBox.x + windowBox.width / 2,
        y: windowBox.y + windowBox.height / 2,
      };
      const display = displays.find(
        (row) =>
          center.x >= row.bounds.x &&
          center.x < row.bounds.x + row.bounds.width &&
          center.y >= row.bounds.y &&
          center.y < row.bounds.y + row.bounds.height,
      );
      check("the fixture's display is in macos_layout", !!display, displays);
      if (!display) return;
      displayId = display.displayId;
      const shot = await call("macos_screenshot", {
        displayId,
        apps: fixtureApps,
      });
      check(
        "there is no app-approval layer for this step",
        shot.meta.appRules === "off",
        shot.meta.appRules,
      );
      check(
        "display capture succeeds",
        shot.ok && shot.images.length === 1,
        shot.error,
      );
      const meta = shot.meta;
      const windows = (meta.windows ?? []) as Json[];
      const foreign = windows.filter(
        (window) => !String(window.bundleId).startsWith(fixturePrefix),
      );
      records.display = {
        displayId,
        windows,
        excluded: meta.excluded,
        redactions: meta.redactions,
        redaction: meta.redaction,
        bounds: meta.bounds,
        pixelWidth: meta.pixelWidth,
        pixelHeight: meta.pixelHeight,
        pixelsPerPoint: meta.pixelsPerPoint,
        ms: shot.ms,
      };
      measurements.displayCaptureMs = shot.ms;
      // Never save an image that could show the user's own apps.
      check(
        "only fixture windows were drawn (image saved only then)",
        foreign.length === 0,
        foreign,
      );
      if (foreign.length > 0 || !shot.images[0]) return;
      const drawnBundles = new Set(windows.map((window) => window.bundleId));
      check(
        "the granted fixture is drawn; denied and never-capture fixtures are not",
        drawnBundles.has(roles.granted.id) &&
          !drawnBundles.has(roles.denied.id) &&
          !drawnBundles.has(roles.sensitive.id),
        [...drawnBundles],
      );
      check(
        "left-out windows are counted, never-capture separately",
        meta.excluded?.apps >= 2 && meta.excluded?.neverCapture >= 1,
        meta.excluded,
      );
      check(
        "bounds are the display's frame in points",
        near(meta.bounds.x, display.bounds.x, 0.5) &&
          near(meta.bounds.width, display.bounds.width, 0.5) &&
          near(meta.pixelsPerPoint, meta.pixelWidth / meta.bounds.width, 0.01),
        { bounds: meta.bounds, display: display.bounds },
      );
      const granted = windows.find(
        (window) => window.bundleId === roles.granted.id,
      );
      check(
        "the drawn window's bounds match the observed window",
        !!granted &&
          near(granted.bounds.x, windowBox.x, 1) &&
          near(granted.bounds.y, windowBox.y, 1),
        { granted: granted?.bounds, windowBox },
      );
      check(
        "the secure field was filled",
        meta.redactions >= 1,
        meta.redactions,
      );
      const path = await saveImage("display", shot.images[0]);
      const origin = { x: meta.bounds.x, y: meta.bounds.y };
      const perPoint = meta.pixelsPerPoint;
      const denied = await fixtureState("denied");
      // AppKit frames have a bottom-left origin on the main display.
      const mainHeight =
        displays.find((row) => row.isMain)?.bounds.height ??
        display.bounds.height;
      const deniedBox: Box = {
        x: denied.frame[0] ?? 0,
        y: mainHeight - (denied.frame[1] ?? 0) - (denied.frame[3] ?? 0),
        width: denied.frame[2] ?? 0,
        height: denied.frame[3] ?? 0,
      };
      const content: Box = {
        ...windowBox,
        y: windowBox.y + 32,
        height: windowBox.height - 32,
      };
      const overlap = intersect(content, deniedBox);
      const drawnBoxes = windows.map((window) => window.bounds as Box);
      const candidates: Box[] = [];
      for (const [fx, fy] of [
        [0.05, 0.1],
        [0.85, 0.1],
        [0.05, 0.85],
        [0.85, 0.85],
        [0.5, 0.5],
        [0.85, 0.5],
      ] as const)
        candidates.push({
          x: display.bounds.x + display.bounds.width * fx,
          y: display.bounds.y + display.bounds.height * fy,
          width: 60,
          height: 60,
        });
      const backgroundBox = candidates.find((box) =>
        drawnBoxes.every((drawn) => !intersect(inset(box, -8), drawn)),
      );
      const regions = [
        { name: "secret", ...inset(toPixels(secretBox, origin, perPoint), 3) },
        ...(overlap
          ? [
              {
                name: "under-denied",
                ...inset(toPixels(overlap, origin, perPoint), 6),
              },
            ]
          : []),
        ...(backgroundBox
          ? [
              {
                name: "background",
                ...toPixels(backgroundBox, origin, perPoint),
              },
            ]
          : []),
        {
          name: "menu-bar",
          ...toPixels(
            {
              x: display.bounds.x + 200,
              y: display.bounds.y + 2,
              width: display.bounds.width - 400,
              height: 18,
            },
            origin,
            perPoint,
          ),
        },
      ];
      const pixels = await probe(path, regions);
      const named = (name: string) =>
        pixels.regions.find((row) => row.name === name);
      records.displayPixels = pixels;
      check(
        "no pixel of the denied (magenta) window",
        (pixels.whole.counts.magenta ?? 0) === 0,
        pixels.whole.counts,
      );
      check(
        "no pixel of the never-capture (blue) window",
        (pixels.whole.counts.blue ?? 0) < 20,
        pixels.whole.counts,
      );
      check(
        "the secure field is filled in the display image",
        fraction(named("secret"), "fill") > 0.98,
        named("secret"),
      );
      check(
        "the granted window shows through where the denied window covers it",
        !!overlap && fraction(named("under-denied"), "green") > 0.95,
        { overlap, measure: named("under-denied") },
      );
      check(
        "desktop areas are the neutral fill, not the wallpaper",
        !!backgroundBox && fraction(named("background"), "background") > 0.98,
        { backgroundBox, measure: named("background") },
      );
      check(
        "the menu bar and its extras are not drawn",
        fraction(named("menu-bar"), "background") > 0.97,
        named("menu-bar"),
      );
    },
  );

  await step("display capture options and zoom", async () => {
    if (!displayId || !secretBox) return;
    const jpeg = await call("macos_screenshot", {
      displayId,
      apps: fixtureApps,
      format: "jpeg",
      maxLongEdge: 900,
    });
    check(
      "jpeg and maxLongEdge apply",
      jpeg.ok &&
        jpeg.images[0]?.mimeType === "image/jpeg" &&
        Math.max(jpeg.meta.pixelWidth, jpeg.meta.pixelHeight) <= 900,
      {
        mimeType: jpeg.images[0]?.mimeType,
        w: jpeg.meta.pixelWidth,
        h: jpeg.meta.pixelHeight,
      },
    );
    const zoom = await call("macos_zoom", { region: inset(secretBox, -6) });
    check(
      "zoom on a display capture finds the filled field",
      zoom.ok &&
        zoom.meta.redactions === 1 &&
        zoom.meta.displayId === displayId,
      {
        redactions: zoom.meta.redactions,
        displayId: zoom.meta.displayId,
        error: zoom.error,
      },
    );
    if (zoom.images[0]) {
      const path = await saveImage("display-zoom", zoom.images[0]);
      const pixels = await probe(path, [
        {
          name: "inner",
          ...inset(
            toPixels(secretBox, zoom.meta.region, zoom.meta.pixelsPerPoint),
            4,
          ),
        },
      ]);
      check(
        "display zoom pixels are the fill",
        fraction(pixels.regions[0], "fill") > 0.98,
        pixels.regions[0],
      );
    }
    const mismatch = await call("macos_zoom", {
      region: secretBox,
      windowId: windowId ?? 1,
    });
    check(
      "zoom naming a window after a display capture: capture_mismatch",
      !mismatch.ok && mismatch.error?.code === "capture_mismatch",
      mismatch.error,
    );
    const both = await call("macos_screenshot", {
      app: roles.granted.id,
      displayId,
    });
    check("app and displayId together are refused", !both.ok, both.error);
    const unknown = await call("macos_screenshot", { displayId: 987654 });
    check(
      "an unknown display: display_not_found",
      !unknown.ok && unknown.error?.code === "display_not_found",
      unknown.error,
    );
  });

  await step("the list changing after a capture refuses zoom", async () => {
    if (!secretBox) return;
    const shot = await call("macos_screenshot", { app: roles.granted.id });
    check("granted screenshot before the change", shot.ok, shot.error);
    await writeTestDomain([roles.sensitive.id, roles.granted.id], true);
    let zoom: Result | undefined;
    for (let attempt = 0; attempt < 10; attempt++) {
      zoom = await call("macos_zoom", { region: secretBox });
      if (!zoom.ok) break;
      await sleep(300);
    }
    check(
      "zoom of an app added to the list: capture_excluded",
      !zoom?.ok && zoom?.error?.code === "capture_excluded",
      zoom?.error ?? zoom?.meta,
    );
    await writeTestDomain([roles.sensitive.id], true);
    let back: Result | undefined;
    for (let attempt = 0; attempt < 10; attempt++) {
      back = await call("macos_screenshot", { app: roles.granted.id });
      if (back.ok) break;
      await sleep(300);
    }
    check("captures resume once the user removes it", !!back?.ok, back?.error);
  });

  await step("recordings fill the secure field in every frame", async () => {
    if (!secretBox || !windowBox) return;
    const refused = await call("macos_record", {
      action: "start",
      app: roles.granted.id,
      engine: "recording_output",
      directory: dir,
    });
    check(
      "recording_output is refused (it cannot fill fields)",
      !refused.ok &&
        [
          "recording_redaction_unsupported",
          "recording_engine_unavailable",
        ].includes(refused.error?.code ?? ""),
      refused.error,
    );
    const started = await call("macos_record", {
      action: "start",
      app: roles.granted.id,
      maxDurationMs: 8000,
      directory: dir,
    });
    check(
      "auto recording starts with the asset writer",
      started.ok && started.data.recording?.engine === "asset_writer",
      started.error ?? started.data.recording,
    );
    if (!started.ok) return;
    await sleep(2500);
    const stopped = await call("macos_record", { action: "stop" });
    const recording = stopped.data.recordings?.[0] ?? stopped.data.recording;
    records.recording = recording;
    check(
      "the recording finished with masked frames",
      recording?.state === "finished" &&
        recording?.redaction?.maxRegions >= 1 &&
        recording?.redaction?.maskedFrames >= 1 &&
        recording?.redactions >= 1,
      recording,
    );
    const link = stopped.links[0];
    check(
      "the stop result links the finished file (resource_link, video/mp4)",
      !!link &&
        link.mimeType === "video/mp4" &&
        link.uri === pathToFileURL(recording?.path ?? "/").href,
      { link, path: recording?.path },
    );
    if (recording?.state !== "finished") return;
    const perPoint = recording.pixelWidth / windowBox.width;
    for (const time of [0.3, 1.2, 2.2]) {
      const pixels = await probe(
        recording.path,
        [
          {
            name: "secret",
            ...inset(toPixels(secretBox, windowBox, perPoint), 4),
          },
        ],
        time,
      );
      check(
        `video frame at ${time} s: secure field filled`,
        fraction(pixels.regions[0], "fill") > 0.95,
        pixels.regions[0],
      );
    }
  });

  await step(
    "display capture with explicit block removed draws every app but the worker and never-capture apps",
    async () => {
      if (!displayId || !windowBox || !secretBox) return;
      await writeTestDomain([roles.sensitive.id], false);
      let rules: unknown;
      for (let attempt = 0; attempt < 10; attempt++) {
        rules = (await call("macos_consent")).data.settings?.enforced;
        if (rules === false) break;
        await sleep(300);
      }
      check("app rules are off", rules === false, rules);
      const denied = await call("macos_screenshot", { app: roles.denied.id });
      check(
        "with rules off the finance fixture can be captured",
        denied.ok,
        denied.error,
      );
      const shot = await call("macos_screenshot", {
        displayId,
        apps: fixtureApps,
      });
      const meta = shot.meta;
      const windows = (meta.windows ?? []) as Json[];
      const bundles = new Set(windows.map((window) => window.bundleId));
      const foreign = windows.filter(
        (window) =>
          !String(window.bundleId).startsWith(fixturePrefix) &&
          window.bundleId !== roles.denied.id,
      );
      records.displayRulesOff = {
        windows,
        excluded: meta.excluded,
        appRules: meta.appRules,
        redactions: meta.redactions,
      };
      check(
        "only fixture windows were drawn (image saved only then)",
        shot.ok && foreign.length === 0,
        foreign,
      );
      check(
        "granted and denied fixtures drawn; never-capture fixture and the worker are not",
        meta.appRules === "off" &&
          bundles.has(roles.granted.id) &&
          bundles.has(roles.denied.id) &&
          !bundles.has(roles.sensitive.id) &&
          !bundles.has("dev.novnski.macos-computer-use.worker") &&
          meta.excluded?.neverCapture >= 1,
        {
          bundles: [...bundles],
          excluded: meta.excluded,
          appRules: meta.appRules,
        },
      );
      if (foreign.length > 0 || !shot.images[0]) return;
      const path = await saveImage("display-rules-off", shot.images[0]);
      const origin = { x: meta.bounds.x, y: meta.bounds.y };
      const perPoint = meta.pixelsPerPoint;
      const pixels = await probe(path, [
        { name: "secret", ...inset(toPixels(secretBox, origin, perPoint), 3) },
        {
          name: "granted-left",
          ...toPixels(
            {
              x: windowBox.x + 8,
              y: windowBox.y + 40,
              width: 20,
              height: windowBox.height - 60,
            },
            origin,
            perPoint,
          ),
        },
      ]);
      const named = (name: string) =>
        pixels.regions.find((row) => row.name === name);
      check(
        "the denied fixture's magenta window is drawn",
        (pixels.whole.counts.magenta ?? 0) > 1000,
        pixels.whole.counts,
      );
      check(
        "no pixel of the never-capture (blue) window",
        (pixels.whole.counts.blue ?? 0) < 20,
        pixels.whole.counts,
      );
      check(
        "the granted window is drawn",
        fraction(named("granted-left"), "green") > 0.9,
        named("granted-left"),
      );
      check(
        "the secure field is still filled",
        fraction(named("secret"), "fill") > 0.98,
        named("secret"),
      );
      await writeTestDomain([roles.sensitive.id], true);
    },
  );

  await step("the user's focus was kept", async () => {
    const kept = assertUserFocusKept(userFront, "capture-privacy");
    check("frontmost app unchanged (or changed by the user)", true, kept);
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
