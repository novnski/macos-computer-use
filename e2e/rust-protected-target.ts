// Rust protected-target E2E. Runs only in the SSD-backed test VM. The ordinary fixture bundle uses
// a harmless bundle id but deliberately names its executable SecurityAgent; resolver fallback must
// refuse observation and capture before any Accessibility or pixel read.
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
import { migrationProbeEnvironment } from "./rust-environment.js";
import { signForTests } from "./sign.js";

const root = resolve(import.meta.dir, "..");
const artifact = resolve(root, `artifacts/rust-protected-target-${Date.now()}`);
const privateDirectory = resolve(artifact, "private");
const traceFile = resolve(privateDirectory, "trace.jsonl");
const fixtureState = resolve(privateDirectory, "fixture.json");
const fixtureDirectory = resolve(artifact, "Protected Target Fixture.app");
const fixtureBinary = resolve(fixtureDirectory, "Contents/MacOS/SecurityAgent");
const bundleId = "dev.novnski.macos-computer-use.fixture.protected-fallback";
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
    "e2e/RustReadBudgetFixture.swift",
    "-o",
    fixtureBinary,
  ],
  { cwd: root, stdio: "inherit" },
);
await writeFile(
  resolve(fixtureDirectory, "Contents/Info.plist"),
  `<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>${bundleId}</string><key>CFBundleName</key><string>Protected Target Fixture</string><key>CFBundleExecutable</key><string>SecurityAgent</string><key>CFBundlePackageType</key><string>APPL</string></dict></plist>`,
);
signForTests(fixtureDirectory);

type FixtureState = { pid: number; active: boolean };
const readState = async (): Promise<FixtureState> =>
  JSON.parse(await readFile(fixtureState, "utf8"));
const userFront = frontmostApp();
const client = new Client({ name: "rust-protected-target-e2e", version: "1" });
let fixture: BackgroundApp | undefined;
let observeRefusal = "";
let captureRefusal = "";
let stderr = "";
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
      ...Object.fromEntries(
        Object.entries(process.env).filter(
          (entry): entry is [string, string] => entry[1] !== undefined,
        ),
      ),
      MACOS_COMPUTER_USE_MIGRATION_PROBE: "1",
      MACOS_COMPUTER_USE_TRACE_FILE: traceFile,
      MACOS_COMPUTER_USE_LOG_STDERR: "0",
      MACOS_COMPUTER_USE_RUN_ID: "rust-protected-target-e2e",
      MACOS_COMPUTER_USE_SUITE: "rust-protected-target",
      MACOS_COMPUTER_USE_TASK_ID: "executable-fallback",
      MACOS_COMPUTER_USE_EPISODE_ID: "single",
    }),
    stderr: "pipe",
  });
  transport.stderr?.on("data", (chunk) => {
    stderr += String(chunk);
  });
  await client.connect(transport);
  const observed = await client.callTool(
    {
      name: "mcu_rust_observe",
      arguments: { app: bundleId, limit: 50, max_depth: 8 },
    },
    { timeout: 30_000 },
  );
  observeRefusal =
    observed.content.find((item) => item.type === "text")?.text ?? "";
  assert.equal(observed.isError, true, observeRefusal);
  assert.match(observeRefusal, /security_dialog_protected/);
  assert.match(observeRefusal, /system_security/);

  const captured = await client.callTool(
    { name: "mcu_rust_screenshot", arguments: { app: bundleId } },
    { timeout: 30_000 },
  );
  captureRefusal =
    captured.content.find((item) => item.type === "text")?.text ?? "";
  assert.equal(captured.isError, true, captureRefusal);
  assert.match(captureRefusal, /security_dialog_protected/);
  assert.equal(
    captured.content.some((item) => item.type === "image"),
    false,
    "protected capture returns no pixels",
  );
  assert.equal((await readState()).active, false);
  assertUserFocusKept(userFront, "Rust protected target refusal");
} finally {
  await client.close().catch(() => {});
  fixture?.kill();
  await Promise.race([
    fixture?.exited ?? Promise.resolve(),
    new Promise((resolveWait) => setTimeout(resolveWait, 5_000)),
  ]);
}

const trace = (await readFile(traceFile, "utf8"))
  .trim()
  .split("\n")
  .map((line) => JSON.parse(line) as Record<string, unknown>);
for (const operation of ["engine.observe", "engine.capture"]) {
  assert.ok(
    trace.some(
      (event) =>
        event.event === "span_end" &&
        (event.fields as Record<string, unknown>)?.operation === operation &&
        (event.fields as Record<string, unknown>)?.outcome === "refused" &&
        (event.fields as Record<string, unknown>)?.elements === undefined &&
        (event.fields as Record<string, unknown>)?.pngBytes === undefined,
    ),
    `${operation} is a metadata-only refusal`,
  );
}
await writeFile(
  resolve(artifact, "result.json"),
  `${JSON.stringify(
    {
      outcome: "passed",
      fixturePid: fixture?.pid,
      observeRefusal,
      captureRefusal,
      fixture: await readState(),
      traceEvents: trace.length,
    },
    null,
    2,
  )}\n`,
);
assert.equal(stderr, "", `Rust server stderr was not quiet: ${stderr}`);
console.log(`rust protected target passed: ${artifact}`);
