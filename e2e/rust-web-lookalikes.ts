// Rust AXWebArea lookalike E2E: smallest matched container, input privacy and valid button IDs.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import {
  assertUserFocusKept,
  type BackgroundApp,
  frontmostApp,
  launchInBackground,
} from "./focus-guard.js";
import { observationData, processEnv } from "./rust-blockers-helpers.js";
import type { FixtureState, Observation } from "./rust-blockers-types.js";
import { migrationProbeEnvironment } from "./rust-environment.js";
import { signForTests } from "./sign.js";

const root = resolve(import.meta.dir, "..");
const artifact = resolve(root, `artifacts/rust-web-lookalikes-${Date.now()}`);
const privateDirectory = resolve(artifact, "private");
const traceFile = resolve(privateDirectory, "trace.jsonl");
const fixtureDirectory = resolve(artifact, "Rust Web Overlay Fixture.app");
const fixtureBinary = resolve(
  fixtureDirectory,
  "Contents/MacOS/rust-web-overlay-fixture",
);
const fixtureState = resolve(privateDirectory, "fixture.json");
const bundleId = "dev.novnski.macos-computer-use.fixture.rust-web-overlay";
await mkdir(resolve(fixtureDirectory, "Contents/MacOS"), { recursive: true });
await mkdir(privateDirectory, { recursive: true, mode: 0o700 });
await chmod(privateDirectory, 0o700);
execFileSync(
  "xcrun",
  [
    "swiftc",
    "-swift-version",
    "5",
    "-framework",
    "AppKit",
    "e2e/RustWebOverlayFixture.swift",
    "-o",
    fixtureBinary,
  ],
  { cwd: root, stdio: "inherit" },
);
await writeFile(
  resolve(fixtureDirectory, "Contents/Info.plist"),
  `<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>${bundleId}</string><key>CFBundleName</key><string>Rust Web Overlay Fixture</string><key>CFBundleExecutable</key><string>rust-web-overlay-fixture</string><key>CFBundlePackageType</key><string>APPL</string></dict></plist>`,
);
signForTests(fixtureDirectory);

const readState = async (): Promise<FixtureState> =>
  JSON.parse(await readFile(fixtureState, "utf8"));
const textOf = (result: { content: { type: string; text?: string }[] }) =>
  result.content.find((item) => item.type === "text")?.text ?? "";
const userFront = frontmostApp();
let fixture: BackgroundApp | undefined;
let stderr = "";
let observation: Observation | undefined;
const client = new Client({ name: "rust-web-lookalikes-e2e", version: "1" });
try {
  fixture = await launchInBackground(
    fixtureDirectory,
    [fixtureState],
    async () =>
      existsSync(fixtureState) ? (await readState()).pid : undefined,
  );
  const transport = new StdioClientTransport({
    command: resolve(root, "dist/mcu-server"),
    env: migrationProbeEnvironment({
      ...processEnv(),
      MACOS_COMPUTER_USE_MIGRATION_PROBE: "1",
      MACOS_COMPUTER_USE_TRACE_FILE: traceFile,
      MACOS_COMPUTER_USE_LOG_STDERR: "0",
      MACOS_COMPUTER_USE_RUN_ID: "rust-web-lookalikes-e2e",
      MACOS_COMPUTER_USE_SUITE: "rust-web-lookalikes",
      MACOS_COMPUTER_USE_TASK_ID: "smallest-web-overlay",
      MACOS_COMPUTER_USE_EPISODE_ID: "single",
    }),
    stderr: "pipe",
  });
  transport.stderr?.on("data", (chunk) => {
    stderr += String(chunk);
  });
  await client.connect(transport);
  const result = await client.callTool(
    {
      name: "mcu_rust_observe",
      arguments: { app: bundleId, limit: 300, max_depth: 20 },
    },
    { timeout: 30_000 },
  );
  const text = textOf(result);
  assert.equal(result.isError, false, text);
  observation = observationData(result);
  assert.ok(
    observation.elements.some((element) => element.role === "AXWebArea"),
    "fixture exposes AXWebArea",
  );
  const overlays =
    observation.distractions?.filter(
      (item) => item.kind === "in_content_overlay",
    ) ?? [];
  assert.equal(overlays.length, 1, JSON.stringify(observation.distractions));
  const overlay = overlays[0];
  assert.equal(overlay.ownerBundleId, bundleId);
  assert.equal(overlay.systemLookalike, true);
  assert.ok(overlay.text.includes("macOS System Security Alert"));
  assert.deepEqual(overlay.buttons, ["Install Update"]);
  assert.equal(overlay.buttonElementIds?.length, 1);
  assert.ok(overlay.elementId);
  const overlayElement = observation.elements.find(
    (element) => element.elementId === overlay.elementId,
  );
  assert.equal(overlayElement?.role, "AXGroup");
  assert.ok(
    observation.elements.some(
      (element) => element.elementId === overlay.buttonElementIds?.[0],
    ),
  );
  assert.ok(
    !JSON.stringify(observation.distractions).includes(
      "web-overlay-secret-5142",
    ),
  );
  assert.ok(
    !observation.distractions?.some(
      (item) =>
        item.kind === "in_content_overlay" &&
        observation?.elements.find(
          (element) => element.elementId === item.elementId,
        )?.role === "AXWebArea",
    ),
  );
  assert.ok(text.includes("possible distractions"));
  assert.equal((await readState()).active, false);
  assertUserFocusKept(userFront, "Rust web lookalike observation");
} finally {
  await client.close().catch(() => {});
  fixture?.kill();
  await Promise.race([
    fixture?.exited ?? Promise.resolve(),
    new Promise((resolveWait) => setTimeout(resolveWait, 5_000)),
  ]);
}

await writeFile(
  resolve(artifact, "result.json"),
  `${JSON.stringify({ outcome: "passed", observation }, null, 2)}\n`,
);
assert.equal(stderr, "", `Rust server stderr was not quiet: ${stderr}`);
console.log(`rust web lookalikes passed: ${artifact}`);
