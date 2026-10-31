// Strict opt-in native display matrix. Missing hardware evidence is blocked, never passed.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { hostname } from "node:os";
import { resolve } from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { type BackgroundApp, launchInBackground } from "./focus-guard.js";
import {
  displayScales,
  type FixtureWindow,
  type Inventory,
  near,
  planNativeDisplays,
  sameTopology,
} from "./rust-capture-display-geometry.js";
import { assertNativeDisplayPixels } from "./rust-capture-display-oracle.js";
import type { CaptureMetadata } from "./rust-capture-pixels.js";
import { eventually, waitForNativeTarget } from "./rust-capture-readiness.js";
import { migrationProbeEnvironment } from "./rust-environment.js";
import { signForTests } from "./sign.js";

assert.equal(process.env.MACOS_COMPUTER_USE_E2E_VM, "1", "run through vm-e2e");
const hypervisor = execFileSync(
  "/usr/sbin/sysctl",
  ["-n", "kern.hv_vmm_present"],
  {
    encoding: "utf8",
  },
).trim();
assert.equal(hypervisor, "1", "native display suite requires an actual E2E VM");
const root = resolve(import.meta.dir, "..");
const artifact = resolve(root, `artifacts/rust-capture-displays-${Date.now()}`);
const privateDirectory = resolve(artifact, "private");
await mkdir(privateDirectory, { recursive: true, mode: 0o700 });
const app = resolve(privateDirectory, "Native Capture Displays.app");
const binary = resolve(app, "Contents/MacOS/fixture");
const bundle = "dev.novnski.macos-computer-use.native-capture-displays";
const statePath = resolve(privateDirectory, "fixture-state.json");
const domain = `dev.novnski.macos-computer-use.display.e2e.${process.pid}`;
const traceFile = resolve(privateDirectory, "trace.jsonl");
const connection = new Client({
  name: "rust-capture-displays-e2e",
  version: "1",
});
type State = { pid: number; windows: FixtureWindow[]; inventory: Inventory };
let fixture: BackgroundApp | undefined;
let outcome: "failed" | "blocked" | "passed" = "failed";
const evidence: Record<string, unknown> = {};
const cases: Record<string, unknown>[] = [];

async function state() {
  return JSON.parse(await readFile(statePath, "utf8")) as State;
}
async function snapshot(name: string): Promise<Inventory> {
  const path = resolve(artifact, name);
  execFileSync(binary, ["--inventory", path], { cwd: root });
  return JSON.parse(await readFile(path, "utf8")) as Inventory;
}

try {
  await mkdir(resolve(app, "Contents/MacOS"), { recursive: true });
  execFileSync(
    "xcrun",
    [
      "swiftc",
      "-swift-version",
      "5",
      "-framework",
      "AppKit",
      "e2e/CaptureDisplayFixture.swift",
      "-o",
      binary,
    ],
    { cwd: root, stdio: "inherit" },
  );
  await writeFile(
    resolve(app, "Contents/Info.plist"),
    `<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>${bundle}</string><key>CFBundleName</key><string>Native Capture Displays</string><key>CFBundleExecutable</key><string>fixture</string><key>CFBundlePackageType</key><string>APPL</string><key>NSHighResolutionCapable</key><true/></dict></plist>`,
  );
  signForTests(app);
  const inventory = await snapshot("inventory.json");
  const plan = planNativeDisplays(inventory);
  Object.assign(evidence, { inventory, plan });
  if (!plan.ready) {
    outcome = "blocked";
    process.exitCode = 2;
    await writeFile(
      resolve(artifact, "preflight-refusal.json"),
      `${JSON.stringify(
        {
          outcome,
          code: "physical_display_evidence_unavailable",
          reasons: plan.reasons,
          screenshotsAttempted: 0,
          productRefusal: false,
        },
        null,
        2,
      )}\n`,
    );
  } else {
    const planPath = resolve(privateDirectory, "plan.json");
    await writeFile(planPath, JSON.stringify(plan.scenarios));
    fixture = await launchInBackground(app, [statePath, planPath], async () =>
      existsSync(statePath) ? (await state()).pid : undefined,
    );
    await eventually(async () => {
      const current = await state();
      return (
        current.windows.length === plan.scenarios.length &&
        current.windows.every(
          (window) =>
            window.compositorReady && window.ownerPid === fixture?.pid,
        )
      );
    }, "native display fixture did not reach Quartz");
    const probe = resolve(privateDirectory, "pixel-probe");
    execFileSync(
      "xcrun",
      ["swiftc", "-swift-version", "5", "e2e/PixelProbe.swift", "-o", probe],
      { cwd: root, stdio: "inherit" },
    );
    signForTests(probe);
    await connection.connect(
      new StdioClientTransport({
        command: resolve(root, "dist/mcu-server"),
        env: migrationProbeEnvironment({
          ...Object.fromEntries(
            Object.entries(process.env).filter(
              (entry): entry is [string, string] => entry[1] !== undefined,
            ),
          ),
          MACOS_COMPUTER_USE_MIGRATION_PROBE: "1",
          MACOS_COMPUTER_USE_MIGRATION_SETTINGS_DOMAIN: domain,
          MACOS_COMPUTER_USE_TRACE_FILE: traceFile,
          MACOS_COMPUTER_USE_LOG_STDERR: "0",
          MACOS_COMPUTER_USE_SUITE: "rust-capture-displays",
        }),
      }),
    );
    await waitForNativeTarget(connection, fixture.pid);
    for (const scenario of plan.scenarios) {
      const current = await state();
      sameTopology(inventory, current.inventory);
      const window = current.windows.find(
        (item) => item.name === scenario.name,
      );
      assert.ok(window);
      for (const key of ["x", "y", "width", "height"] as const)
        near(window.frame[key], scenario.frame[key], 1);
      const result = await connection.callTool(
        {
          name: "mcu_rust_screenshot",
          arguments: {
            app: String(fixture.pid),
            window_id: window.windowId,
          },
        },
        { timeout: 15_000 },
      );
      const text =
        result.content.find((item) => item.type === "text")?.text ?? "";
      const row: Record<string, unknown> = {
        name: scenario.name,
        window,
        response: text,
      };
      cases.push(row);
      assert.notEqual(result.isError, true, text);
      const metadata = JSON.parse(text) as CaptureMetadata;
      row.metadata = metadata;
      const image = result.content.find((item) => item.type === "image");
      assert.ok(image && image.type === "image");
      row.pixels = await assertNativeDisplayPixels(
        probe,
        artifact,
        window,
        metadata,
        inventory,
        Buffer.from(image.data, "base64"),
      );
      sameTopology(
        inventory,
        await snapshot(`${scenario.name}-inventory.json`),
      );
    }
    const finalInventory = await snapshot("final-inventory.json");
    sameTopology(inventory, finalInventory);
    evidence.finalInventory = finalInventory;
    evidence.unequalPhysicalAxisDensityObserved = inventory.displays.some(
      (display) => {
        const scale = displayScales(display);
        return Math.abs(scale.x - scale.y) > 0.001;
      },
    );
    outcome = "passed";
  }
} catch (error) {
  evidence.failure = String(error);
  process.exitCode = 1;
} finally {
  await connection.close().catch(() => {});
  fixture?.kill();
  if (fixture) await fixture.exited;
  const manifest = await readFile(
    resolve(root, "dist/rust-build-manifest.json"),
    "utf8",
  ).catch(() => null);
  try {
    evidence.buildManifest = manifest ? JSON.parse(manifest) : null;
  } catch {
    evidence.buildManifest = null;
    evidence.buildManifestError = "malformed build manifest";
  }
  evidence.buildProvenanceVerified = false;
  evidence.serverSha256 = await readFile(resolve(root, "dist/mcu-server"))
    .then((bytes) => createHash("sha256").update(bytes).digest("hex"))
    .catch(() => null);
  await writeFile(
    resolve(artifact, "result.json"),
    `${JSON.stringify(
      {
        outcome,
        createdAt: new Date().toISOString(),
        vm: { hostname: hostname(), hypervisor },
        physicalMonitorHardwareCertified: false,
        evidence,
        cases,
        traceFile,
      },
      null,
      2,
    )}\n`,
  );
}
console.log(JSON.stringify({ outcome, artifact, cases: cases.length }));
