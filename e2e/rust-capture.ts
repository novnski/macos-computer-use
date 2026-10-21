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
type Box = { x: number; y: number; width: number; height: number };
type Metadata = {
  app: { pid: number };
  windowId: number;
  frame: Box;
  pixelWidth: number;
  pixelHeight: number;
  pixelsPerPoint: number;
  redactions: number;
  redactedRegions: Box[];
  captureEngine: string;
  confirmation: string;
  elapsedMs: number;
  displays: {
    displayId: number;
    frame: Box;
    scaleX: number;
    scaleY: number;
    rotationDegrees: number;
  }[];
};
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
  };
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
async function capture(
  connection: Client,
  app: string,
  windowId?: number,
  signal?: AbortSignal,
) {
  return connection.callTool(
    {
      name: "mcu_rust_screenshot",
      arguments: {
        app,
        ...(windowId === undefined ? {} : { window_id: windowId }),
      },
    },
    { timeout: 15_000, signal },
  );
}

type TraceEvent = {
  event: string;
  fields?: { operation?: string; outcome?: string; pngBytes?: number };
};
async function captureEvents(event: string): Promise<TraceEvent[]> {
  const rows = (await readFile(traceFile, "utf8").catch(() => ""))
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as TraceEvent);
  return rows.filter(
    (row) => row.event === event && row.fields?.operation === "engine.capture",
  );
}
async function eventually(check: () => Promise<boolean>, message: string) {
  const deadline = performance.now() + 3_000;
  while (performance.now() < deadline) {
    if (await check()) return;
    await Bun.sleep(5);
  }
  assert.fail(message);
}
function refusal(result: Awaited<ReturnType<typeof capture>>, code: RegExp) {
  const text = result.content.find((item) => item.type === "text")?.text ?? "";
  assert.equal(result.isError, true, text);
  assert.match(text, code);
  assert.equal(
    result.content.some((item) => item.type === "image"),
    false,
    "refusals never return pixels",
  );
  failures.push(text);
}

try {
  const granted = await fixture(
    "Rust Capture Granted",
    bundleId,
    "e2e/CapturePrivacyFixture.swift",
  );
  const connection = await client();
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
      const png = Buffer.from(image.data, "base64");
      assert.equal(png.subarray(0, 8).toString("hex"), "89504e470d0a1a0a");
      const imagePath = resolve(artifact, "redacted.png");
      await writeFile(imagePath, png);
      const region = metadata.redactedRegions[0];
      const sx = metadata.pixelWidth / metadata.frame.width;
      const sy = metadata.pixelHeight / metadata.frame.height;
      const queries = resolve(privateDirectory, "queries.json");
      await writeFile(
        queries,
        JSON.stringify({
          classes: { green: [0, 176, 79, 24] },
          regions: [
            {
              name: "secure",
              x: Math.ceil((region.x - metadata.frame.x + 3) * sx),
              y: Math.ceil((region.y - metadata.frame.y + 3) * sy),
              width: Math.floor((region.width - 6) * sx),
              height: Math.floor((region.height - 6) * sy),
            },
          ],
        }),
      );
      const pixels = JSON.parse(
        execFileSync(probe, [imagePath, queries], { encoding: "utf8" }),
      ) as {
        whole: { counts: { green: number } };
        regions: { min: number[]; max: number[] }[];
      };
      assert.ok(
        pixels.whole.counts.green > 20_000,
        "real fixture pixels retain their colour",
      );
      assert.deepEqual(pixels.regions[0].min, [120, 120, 120]);
      assert.deepEqual(pixels.regions[0].max, [120, 120, 120]);
      await writeFile(
        resolve(artifact, "pixels.json"),
        `${JSON.stringify(pixels, null, 2)}\n`,
      );
    }
  }
  const focused = await capture(connection, bundleId);
  assert.equal(focused.isError, false, JSON.stringify(focused));
  refusal(
    await capture(connection, bundleId, 4_294_967_295),
    /window.*not.*found|window_not_found/i,
  );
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
      await capture(connection, overlap.bundle, windowId),
      /window.*not.*found|window_not_found/i,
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
    await capture(connection, slowFrame.bundle),
    /capture_privacy_incomplete/,
  );
  privacyRegressions.slowWindowGeometry = { outcome: "refused_without_pixels" };
  const slow = await fixture(
    "Rust Capture Unreadable",
    "dev.novnski.macos-computer-use.fixture.capture-slow",
    "e2e/RustSlowReadFixture.swift",
  );
  refusal(await capture(connection, slow.bundle), /capture_privacy_incomplete/);
  refusal(
    await capture(connection, slow.bundle, granted.windowId),
    /window.*not.*found|window_not_found/i,
  );
  const starts = (await captureEvents("span_start")).length;
  const cancellation = new AbortController();
  const cancelled = capture(
    connection,
    slow.bundle,
    undefined,
    cancellation.signal,
  ).then(
    () => "unexpected success",
    (error: unknown) => String(error),
  );
  await eventually(
    async () => (await captureEvents("span_start")).length > starts,
    "capture did not reach the engine",
  );
  cancellation.abort();
  assert.match(await cancelled, /abort|cancel/i);
  await eventually(
    async () =>
      (await captureEvents("span_end")).some(
        (row) => row.fields?.outcome === "cancelled",
      ),
    "engine did not acknowledge capture cancellation",
  );
  const cancelledEvent = (await captureEvents("span_end")).find(
    (row) => row.fields?.outcome === "cancelled",
  );
  assert.equal(cancelledEvent?.fields?.pngBytes, undefined);
  assert.equal(
    (await capture(connection, bundleId, granted.windowId)).isError,
    false,
    "a fresh capture works after cancellation",
  );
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
