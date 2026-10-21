// VM-only ScreenCaptureKit integration evidence. Real AppKit secure fields and pixel probes
// establish the returned PNG's privacy contract; no synthetic image stands in for native pixels.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import {
  assertUserFocusKept,
  type BackgroundApp,
  frontmostApp,
  launchInBackground,
} from "./focus-guard.js";
import { captureWindow as capture } from "./rust-capture-client.js";
import {
  assertPrivateCapturePixels,
  type CaptureMetadata as Metadata,
} from "./rust-capture-pixels.js";
import {
  eventually,
  waitForNativeCaptureTree,
  waitForNativeTarget,
} from "./rust-capture-readiness.js";
import { captureRefusal, windowNotFound } from "./rust-capture-refusals.js";
import {
  prepareCaptureJs,
  verifyCaptureJs,
} from "./rust-js-native-coexistence.js";
import { signForTests } from "./sign.js";

assert.equal(process.env.MACOS_COMPUTER_USE_E2E_VM, "1", "run through vm-e2e");
assert.equal(
  execFileSync("/usr/sbin/sysctl", ["-n", "kern.hv_vmm_present"], {
    encoding: "utf8",
  }).trim(),
  "1",
);
const root = resolve(import.meta.dir, "..");
const artifact = resolve(root, `artifacts/rust-capture-${Date.now()}`);
const privateDirectory = resolve(artifact, "private");
const domain = `dev.novnski.macos-computer-use.capture.e2e.${process.pid}`;
const bundleId = "dev.novnski.macos-computer-use.fixture.capture-granted";
await mkdir(privateDirectory, { recursive: true, mode: 0o700 });
const traceFile = resolve(privateDirectory, "trace.jsonl");
const probe = resolve(privateDirectory, "pixel-probe");
execFileSync(
  "xcrun",
  ["swiftc", "-swift-version", "5", "e2e/PixelProbe.swift", "-o", probe],
  { cwd: root, stdio: "inherit" },
);
signForTests(probe);
type Fixture = {
  process: BackgroundApp;
  bundle: string;
  state: string;
  windowId: number;
  overlappingWindowId: number;
  accessibleWindowCount: number;
};
const fixtures: Fixture[] = [];
const clients: Client[] = [];
const failures: string[] = [];
const refusal = captureRefusal(failures);
const privacyRegressions: Record<string, unknown> = {};
const timings: number[] = [];
let firstMetadata: Metadata | undefined;
let metadataBytes = 0;
let performanceGate: Record<string, unknown> = {
  outcome: "measured_only",
  reason: "no fresh alternating baseline supplied",
};
let outcome = "failed";
const userFront = frontmostApp();

async function fixture(
  name: string,
  bundle: string,
  source: string,
  arguments_: string[] = [],
): Promise<Fixture> {
  const app = resolve(privateDirectory, `${name}.app`);
  const binary = resolve(app, "Contents/MacOS/fixture");
  const state = resolve(privateDirectory, `${name}.json`);
  await mkdir(resolve(app, "Contents/MacOS"), { recursive: true });
  execFileSync(
    "xcrun",
    [
      "swiftc",
      "-swift-version",
      "5",
      "-framework",
      "AppKit",
      source,
      "-o",
      binary,
    ],
    { cwd: root, stdio: "inherit" },
  );
  await writeFile(
    resolve(app, "Contents/Info.plist"),
    `<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>${bundle}</string><key>CFBundleName</key><string>${name}</string><key>CFBundleExecutable</key><string>fixture</string><key>CFBundlePackageType</key><string>APPL</string><key>NSHighResolutionCapable</key><true/></dict></plist>`,
  );
  signForTests(app);
  const process = await launchInBackground(
    app,
    [state, ...arguments_],
    async () =>
      existsSync(state)
        ? (JSON.parse(await readFile(state, "utf8")) as { pid: number }).pid
        : undefined,
  );
  const data = JSON.parse(await readFile(state, "utf8")) as {
    windowNumber?: number;
    overlappingWindowNumber?: number;
    accessibleWindowCount?: number;
    compositorReady?: boolean;
  };
  if (data.compositorReady !== undefined) {
    await eventually(async () => {
      const current = JSON.parse(await readFile(state, "utf8")) as {
        compositorReady?: boolean;
      };
      return current.compositorReady === true;
    }, `${name} did not reach the CoreGraphics on-screen list`);
  }
  const result = {
    process,
    bundle,
    state,
    windowId: data.windowNumber ?? 0,
    overlappingWindowId: data.overlappingWindowNumber ?? 0,
    accessibleWindowCount: data.accessibleWindowCount ?? 0,
  };
  fixtures.push(result);
  return result;
}

async function client(): Promise<Client> {
  const result = new Client({ name: "rust-capture-e2e", version: "1" });
  clients.push(result);
  await result.connect(
    new StdioClientTransport({
      command: resolve(root, "dist/mcu-server"),
      env: {
        ...Object.fromEntries(
          Object.entries(process.env).filter(
            (entry): entry is [string, string] => entry[1] !== undefined,
          ),
        ),
        MACOS_COMPUTER_USE_MIGRATION_PROBE: "1",
        MACOS_COMPUTER_USE_MIGRATION_SETTINGS_DOMAIN: domain,
        MACOS_COMPUTER_USE_TRACE_FILE: traceFile,
        MACOS_COMPUTER_USE_LOG_STDERR: "0",
        MACOS_COMPUTER_USE_SUITE: "rust-capture",
      },
    }),
  );
  return result;
}
try {
  const granted = await fixture(
    "Rust Capture Granted",
    bundleId,
    "e2e/CapturePrivacyFixture.swift",
  );
  const connection = await client();
  await prepareCaptureJs(connection);
  for (let index = 0; index < 20; index++) {
    const started = performance.now();
    const result = await capture(connection, bundleId, granted.windowId);
    timings.push(performance.now() - started);
    const text =
      result.content.find((item) => item.type === "text")?.text ?? "";
    assert.equal(result.isError, false, text);
    const metadata = JSON.parse(text) as Metadata;
    assert.equal(metadata.app.pid, granted.process.pid);
    assert.equal(metadata.windowId, granted.windowId);
    assert.equal(metadata.captureEngine, "screen_capture_kit");
    assert.equal(metadata.redactions, 1);
    assert.equal(metadata.redactedRegions.length, 1);
    assert.ok(
      metadata.pixelWidth > 0 &&
        metadata.pixelHeight > 0 &&
        metadata.pixelsPerPoint > 0,
    );
    assert.match(metadata.confirmation, /system_confirmation_unverified/);
    assert.ok(metadata.displays.length > 0);
    for (const display of metadata.displays) {
      assert.ok(
        display.displayId > 0 && display.scaleX > 0 && display.scaleY > 0,
      );
      assert.ok(Number.isFinite(display.rotationDegrees));
    }
    metadataBytes = Math.max(metadataBytes, Buffer.byteLength(text));
    if (index === 0) {
      firstMetadata = metadata;
      const image = result.content.find((item) => item.type === "image");
      assert.ok(image && image.type === "image");
      await assertPrivateCapturePixels(
        probe,
        privateDirectory,
        artifact,
        metadata,
        Buffer.from(image.data, "base64"),
      );
    }
  }
  privacyRegressions.javascriptLifetime = await verifyCaptureJs(
    connection,
    bundleId,
  );
  const translucent = await fixture(
    "Rust Capture Translucent",
    "dev.novnski.macos-computer-use.translucent.capture-granted",
    "e2e/CapturePrivacyFixture.swift",
    ["--translucent-window"],
  );
  await waitForNativeTarget(connection, translucent.process.pid);
  await waitForNativeCaptureTree(
    connection,
    translucent.process.pid,
    "privacy-secret",
  );
  const translucentResult = await capture(
    connection,
    String(translucent.process.pid),
    translucent.windowId,
  );
  const translucentDiagnostic =
    translucentResult.content.find((item) => item.type === "text")?.text ??
    "translucent capture returned no diagnostic";
  assert.equal(
    translucentResult.isError,
    false,
    `${translucentDiagnostic}; fixture=${await readFile(translucent.state, "utf8")}`,
  );
  const translucentImage = translucentResult.content.find(
    (item) => item.type === "image",
  );
  assert.ok(translucentImage && translucentImage.type === "image");
  const translucentPath = resolve(artifact, "translucent.png");
  const translucentQueries = resolve(
    privateDirectory,
    "translucent-queries.json",
  );
  await writeFile(
    translucentPath,
    Buffer.from(translucentImage.data, "base64"),
  );
  // PixelProbe draws the PNG back into a premultiplied bitmap. Correct straight-alpha PNG
  // channels therefore yield the original half-density green; a doubly premultiplied PNG
  // instead yields quarter-density channels near [0,44,20].
  await writeFile(
    translucentQueries,
    JSON.stringify({ classes: { halfGreen: [0, 88, 40, 5] } }),
  );
  const translucentPixels = JSON.parse(
    execFileSync(probe, [translucentPath, translucentQueries], {
      encoding: "utf8",
    }),
  ) as { whole: { counts: { halfGreen?: number } } };
  assert.ok(
    (translucentPixels.whole.counts.halfGreen ?? 0) > 20_000,
    "translucent native pixels must retain straight-alpha PNG colours",
  );
  privacyRegressions.translucentPixels = translucentPixels;
  const offscreen = await fixture(
    "Rust Capture Offscreen",
    "dev.novnski.macos-computer-use.offscreen.capture-granted",
    "e2e/CapturePrivacyFixture.swift",
    ["--offscreen-window"],
  );
  await waitForNativeTarget(connection, offscreen.process.pid);
  await waitForNativeCaptureTree(
    connection,
    offscreen.process.pid,
    "privacy-secret",
  );
  const offscreenResult = await capture(
    connection,
    String(offscreen.process.pid),
    offscreen.windowId,
  );
  assert.equal(offscreenResult.isError, false, JSON.stringify(offscreenResult));
  const offscreenMetadata = JSON.parse(
    offscreenResult.content.find((item) => item.type === "text")?.text ?? "",
  ) as Metadata;
  assert.ok(offscreenMetadata.displays.length > 0);
  assert.ok(
    offscreenMetadata.displays.every(
      (display) => offscreenMetadata.frame.x + 20 < display.frame.x,
    ),
    "the pixel probe must be outside every intersecting physical display",
  );
  const offscreenImage = offscreenResult.content.find(
    (item) => item.type === "image",
  );
  assert.ok(offscreenImage && offscreenImage.type === "image");
  const offscreenPath = resolve(artifact, "offscreen.png");
  const offscreenQueries = resolve(privateDirectory, "offscreen-queries.json");
  await writeFile(offscreenPath, Buffer.from(offscreenImage.data, "base64"));
  const offscreenScaleX =
    offscreenMetadata.pixelWidth / offscreenMetadata.frame.width;
  const offscreenScaleY =
    offscreenMetadata.pixelHeight / offscreenMetadata.frame.height;
  await writeFile(
    offscreenQueries,
    JSON.stringify({
      classes: { green: [0, 176, 79, 24] },
      regions: [
        {
          name: "offscreen-left",
          x: Math.round(10 * offscreenScaleX),
          y: Math.round(250 * offscreenScaleY),
          width: Math.max(1, Math.floor(10 * offscreenScaleX)),
          height: Math.max(1, Math.floor(10 * offscreenScaleY)),
        },
      ],
    }),
  );
  const offscreenPixels = JSON.parse(
    execFileSync(probe, [offscreenPath, offscreenQueries], {
      encoding: "utf8",
    }),
  ) as { regions: { pixels: number; counts: { green?: number } }[] };
  assert.ok(offscreenPixels.regions[0].pixels > 0);
  assert.equal(
    offscreenPixels.regions[0].counts.green,
    offscreenPixels.regions[0].pixels,
    "the full-window image must preserve off-display pixels in their original coordinates",
  );
  privacyRegressions.offscreenPixels = {
    metadata: offscreenMetadata,
    pixels: offscreenPixels,
  };
  refusal(await capture(connection, bundleId, 4_294_967_295), windowNotFound);
  const overlap = await fixture(
    "Rust Capture Ambiguous",
    "dev.novnski.macos-computer-use.overlap.capture-granted",
    "e2e/CapturePrivacyFixture.swift",
    ["--ambiguous-overlap"],
  );
  assert.ok(overlap.windowId > 0 && overlap.overlappingWindowId > 0);
  assert.equal(overlap.accessibleWindowCount, 1);
  for (const windowId of [overlap.windowId, overlap.overlappingWindowId]) {
    refusal(
      await capture(connection, String(overlap.process.pid), windowId),
      windowNotFound,
    );
  }
  privacyRegressions.ambiguousWindowMapping = {
    windowIds: [overlap.windowId, overlap.overlappingWindowId],
    accessibleWindowCount: overlap.accessibleWindowCount,
    outcome: "refused_without_pixels",
  };
  const slowFrame = await fixture(
    "Rust Capture Slow Geometry",
    "dev.novnski.macos-computer-use.slow-frame.capture-granted",
    "e2e/CapturePrivacyFixture.swift",
    ["--slow-window-frame"],
  );
  refusal(
    await capture(connection, String(slowFrame.process.pid)),
    /capture_privacy_incomplete/,
  );
  privacyRegressions.slowWindowGeometry = { outcome: "refused_without_pixels" };
  const geometryArm = resolve(privateDirectory, "capture-geometry-arm");
  const geometryRace = await fixture(
    "Rust Capture Geometry Race",
    "dev.novnski.macos-computer-use.geometry-race.capture-granted",
    "e2e/CapturePrivacyFixture.swift",
    [`--capture-geometry-arm=${geometryArm}`],
  );
  await waitForNativeTarget(connection, geometryRace.process.pid);
  await waitForNativeCaptureTree(
    connection,
    geometryRace.process.pid,
    "privacy-secret",
  );
  await writeFile(geometryArm, "armed");
  refusal(
    await capture(
      connection,
      String(geometryRace.process.pid),
      geometryRace.windowId,
    ),
    /capture_privacy_incomplete.*geometry|no on-screen CoreGraphics window matched|window_not_found/i,
  );
  await eventually(
    async () => existsSync(`${geometryArm}.resized`),
    "transient resize receipt was not published",
  );
  assert.equal(await readFile(`${geometryArm}.resized`, "utf8"), "resized");
  assert.equal(
    existsSync(`${geometryArm}.restored`),
    false,
    "the SCK geometry guard must refuse before the second privacy scan",
  );
  privacyRegressions.transientWindowGeometry = {
    receipt: `${geometryArm}.resized`,
    outcome: "refused_before_image_dispatch",
  };
  const slow = await fixture(
    "Rust Capture Unreadable",
    "dev.novnski.macos-computer-use.fixture.capture-slow",
    "e2e/RustSlowReadFixture.swift",
  );
  refusal(
    await capture(connection, String(slow.process.pid)),
    /capture_privacy_incomplete/,
  );
  refusal(
    await capture(connection, String(slow.process.pid), granted.windowId),
    windowNotFound,
  );
  const cancellationSlow = await fixture(
    "Rust Capture Cancellation",
    "dev.novnski.macos-computer-use.fixture.capture-cancel-slow",
    "e2e/RustSlowReadFixture.swift",
  );
  await waitForNativeTarget(connection, cancellationSlow.process.pid);
  const slowReadCountPath = `${cancellationSlow.state}.slow-read-count`;
  const slowReadCount = Number(
    await readFile(slowReadCountPath, "utf8").catch(() => "0"),
  );
  const cancellation = new AbortController();
  const cancelled = capture(
    connection,
    String(cancellationSlow.process.pid),
    undefined,
    cancellation.signal,
  ).then(
    () => "unexpected success",
    (error: unknown) => String(error),
  );
  await eventually(
    async () =>
      Number(await readFile(slowReadCountPath, "utf8").catch(() => "0")) >
      slowReadCount,
    "capture did not enter a fresh native AX read",
  );
  cancellation.abort();
  assert.match(await cancelled, /abort|cancel/i);
  assert.equal(
    (await capture(connection, bundleId, granted.windowId)).isError,
    false,
    "a fresh capture works after cancellation",
  );
  privacyRegressions.callerCancellation = {
    nativeReadReceipt: slowReadCountPath,
    callerOutcome: "aborted_without_result",
    recovery: "fresh_capture_succeeded",
  };
  const captureRaceArm = resolve(privateDirectory, "capture-race-arm");
  const captureRace = await fixture(
    "Rust Capture Preference Race",
    "dev.novnski.macos-computer-use.race.capture-granted",
    "e2e/CapturePrivacyFixture.swift",
    [
      `--never-capture-domain=${domain}`,
      `--never-capture-arm=${captureRaceArm}`,
    ],
  );
  await writeFile(captureRaceArm, "armed");
  const raceResult = await capture(connection, captureRace.bundle);
  assert.equal(
    await readFile(`${captureRaceArm}.changed`, "utf8"),
    "saved",
    "the native AX scan must save never-capture during this request",
  );
  refusal(raceResult, /capture_excluded.*user_list/);
  privacyRegressions.neverCaptureDuringAxScan = {
    preferenceReceipt: `${captureRaceArm}.changed`,
    outcome: "refused_without_pixels",
  };
  await connection.close();
  const settingsJson = resolve(privateDirectory, "settings.json");
  const settingsPlist = resolve(privateDirectory, "settings.plist");
  await writeFile(
    settingsJson,
    JSON.stringify({ ConsentApps: { [bundleId]: { neverCapture: true } } }),
  );
  execFileSync("plutil", [
    "-convert",
    "xml1",
    "-o",
    settingsPlist,
    settingsJson,
  ]);
  execFileSync("defaults", ["import", domain, settingsPlist]);
  const excluded = await client();
  refusal(await capture(excluded, bundleId), /capture_excluded.*user_list/);
  const password = await fixture(
    "Rust Capture Password",
    "com.bitwarden.desktop",
    "e2e/CapturePrivacyFixture.swift",
  );
  refusal(
    await capture(excluded, password.bundle),
    /capture_excluded.*password_manager/,
  );
  let unsupported = "";
  try {
    const result = await excluded.callTool({
      name: "mcu_rust_screenshot",
      arguments: { app: bundleId, video: true },
    });
    assert.equal(result.isError, true);
    assert.equal(
      result.content.some((item) => item.type === "image"),
      false,
    );
    unsupported =
      result.content.find((item) => item.type === "text")?.text ?? "";
  } catch (error) {
    unsupported = String(error);
  }
  assert.match(
    unsupported,
    /unknown field|invalid.*param|invalid.*input/i,
    "unsupported capture modes refuse at the schema",
  );
  // A supplied file permits a numeric comparison, but does not prove the fresh, same-VM,
  // alternating protocol required for a performance verdict. Central validation owns that.
  const baselineFlag = process.argv.indexOf("--baseline");
  if (baselineFlag >= 0) {
    const baseline = JSON.parse(
      await readFile(resolve(process.argv[baselineFlag + 1]), "utf8"),
    ) as {
      performance: { p50: number; metadataBytes: number; samples: number[] };
    };
    const sorted = [...timings].sort((a, b) => a - b);
    const p50 = sorted[Math.ceil(sorted.length * 0.5) - 1];
    assert.ok(baseline.performance.samples.length >= 20);
    assert.ok(
      p50 <= baseline.performance.p50 * 1.05,
      "capture p50 exceeds fresh baseline + 5%",
    );
    assert.ok(
      metadataBytes <= baseline.performance.metadataBytes,
      "capture metadata grew against baseline",
    );
    performanceGate = {
      outcome: "compared_unverified_baseline",
      baseline: process.argv[baselineFlag + 1],
      reason:
        "fresh same-VM alternating provenance requires central validation",
    };
  }
  assertUserFocusKept(userFront, "Rust capture");
  outcome = "passed";
} finally {
  for (const connection of clients) await connection.close().catch(() => {});
  for (const fixture of fixtures) fixture.process.kill();
  await Promise.all(fixtures.map((fixture) => fixture.process.exited));
  try {
    execFileSync("defaults", ["delete", domain], { stdio: "ignore" });
  } catch {
    // An early fixture/permission failure can precede creation of this isolated test domain.
  }
  const sorted = [...timings].sort((a, b) => a - b);
  await writeFile(
    resolve(artifact, "result.json"),
    `${JSON.stringify({ outcome, firstMetadata, failures, privacyRegressions, performance: { samples: timings, p50: sorted[Math.ceil(sorted.length * 0.5) - 1], p95: sorted[Math.ceil(sorted.length * 0.95) - 1], metadataBytes, gate: performanceGate }, traceFile }, null, 2)}\n`,
  );
}
console.log(`rust capture passed: ${artifact}`);
