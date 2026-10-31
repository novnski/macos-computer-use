// Rust scalar-value privacy E2E. Runs only in the SSD-backed test VM against the existing Native
// Actions Fixture. It proves useful plain values cross the Rust boundary while AXSecureTextField
// contents are never read or serialized.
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
import { rustObservation } from "./rust-observation-result.js";
import { signForTests } from "./sign.js";

const root = resolve(import.meta.dir, "..");
const artifact = resolve(root, `artifacts/rust-values-${Date.now()}`);
const privateDirectory = resolve(artifact, "private");
const traceFile = resolve(privateDirectory, "trace.jsonl");
const fixtureState = resolve(privateDirectory, "fixture.json");
const fixtureDirectory = resolve(artifact, "Native Actions Fixture.app");
const fixtureBinary = resolve(
  fixtureDirectory,
  "Contents/MacOS/native-actions-fixture",
);
const bundleId = "dev.novnski.macos-computer-use.fixture.native-actions";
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
    "-framework",
    "WebKit",
    "e2e/NativeActionsFixture.swift",
    "-o",
    fixtureBinary,
  ],
  { cwd: root, stdio: "inherit" },
);
await writeFile(
  resolve(fixtureDirectory, "Contents/Info.plist"),
  `<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>${bundleId}</string><key>CFBundleName</key><string>Native Actions Fixture</string><key>CFBundleExecutable</key><string>native-actions-fixture</string><key>CFBundlePackageType</key><string>APPL</string></dict></plist>`,
);
signForTests(fixtureDirectory);

type FixtureState = {
  pid: number;
  active: boolean;
  prefilled: string;
  secureUnchanged: boolean;
  focus: string;
};
type Element = {
  id: string;
  role?: string;
  subrole?: string;
  title?: string;
  description?: string;
  text?: string;
  value?: string;
  secure: boolean;
  settable?: boolean;
  childCount: number;
  selectedTextRange?: { location: number; length: number } | null;
};
type Observation = {
  observationId: string;
  contentPolicy: string;
  app: { pid: number; bundleId: string; active: boolean };
  elements: Element[];
  elapsedMs: number;
};

const readState = async (): Promise<FixtureState> =>
  JSON.parse(await readFile(fixtureState, "utf8"));
const userFront = frontmostApp();
const client = new Client({ name: "rust-values-e2e", version: "1" });
let fixture: BackgroundApp | undefined;
let observation!: Observation;
let stderr = "";
try {
  fixture = await launchInBackground(
    fixtureDirectory,
    [fixtureState, "main"],
    async () =>
      existsSync(fixtureState) ? (await readState()).pid : undefined,
  );
  await writeFile(`${fixtureState}.cmd`, "focus prefilled");
  const focusDeadline = Date.now() + 5_000;
  while ((await readState()).focus !== "prefilled") {
    if (Date.now() >= focusDeadline) {
      throw new Error(
        `fixture did not focus prefilled: ${JSON.stringify(await readState())}`,
      );
    }
    await Bun.sleep(25);
  }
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
      MACOS_COMPUTER_USE_RUN_ID: "rust-values-e2e",
      MACOS_COMPUTER_USE_SUITE: "rust-values",
      MACOS_COMPUTER_USE_TASK_ID: "secure-value-redaction",
      MACOS_COMPUTER_USE_EPISODE_ID: "single",
    }),
    stderr: "pipe",
  });
  transport.stderr?.on("data", (chunk) => {
    stderr += String(chunk);
  });
  await client.connect(transport);
  const response = await client.callTool(
    {
      name: "mcu_rust_observe",
      arguments: { app: bundleId, limit: 300, max_depth: 12 },
    },
    { timeout: 30_000 },
  );
  const text =
    response.content.find((item) => item.type === "text")?.text ?? "";
  assert.equal(response.isError, false, text);
  assert.ok(text.length > 0, "observation returns compact text");
  assert.ok(
    !text.includes("hunter2"),
    "serialized observation contains no secure value",
  );
  observation = rustObservation<Observation>(response);
  assert.equal(observation.contentPolicy, "scalar_values_secure_redacted");
  assert.equal(observation.app.pid, fixture.pid);
  assert.equal(observation.app.bundleId, bundleId);
  assert.equal(observation.app.active, false);

  const prefilled = observation.elements.find(
    (element) => element.description === "Prefilled field",
  );
  assert.equal(prefilled?.role, "AXTextField");
  assert.equal(prefilled?.secure, false);
  assert.equal(prefilled?.settable, true);
  assert.equal(prefilled?.value, "Keep this text");
  const selected = prefilled?.selectedTextRange;
  assert.ok(
    Number.isInteger(selected?.location) &&
      Number.isInteger(selected?.length) &&
      (selected?.location ?? -1) >= 0 &&
      (selected?.length ?? -1) >= 0 &&
      (selected?.location ?? 0) + (selected?.length ?? 0) <=
        "Keep this text".length,
    `plain field exposes a selected-text range: ${JSON.stringify(prefilled)}`,
  );

  const secret = observation.elements.find(
    (element) => element.description === "Secret field",
  );
  assert.equal(secret?.role, "AXTextField");
  assert.equal(secret?.subrole, "AXSecureTextField");
  assert.equal(secret?.secure, true);
  assert.equal(secret?.settable, undefined);
  assert.equal(secret?.value, "[REDACTED]");
  assert.equal(secret?.childCount, 0);
  assert.equal(secret?.selectedTextRange, undefined);

  const state = await readState();
  assert.equal(state.prefilled, "Keep this text");
  assert.equal(state.secureUnchanged, true);
  assert.equal(state.active, false);
  assertUserFocusKept(userFront, "Rust scalar-value observation");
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
assert.ok(
  trace.some(
    (event) =>
      event.event === "span_end" &&
      (event.fields as Record<string, unknown>)?.operation ===
        "engine.observe" &&
      Number((event.fields as Record<string, unknown>)?.elements) > 0,
  ),
  "trace records only the native element count",
);
const evidence = {
  outcome: "passed",
  fixturePid: fixture?.pid,
  observation,
  fixture: await readState(),
  traceEvents: trace.length,
};
const serializedEvidence = `${JSON.stringify(evidence, null, 2)}\n`;
assert.ok(
  !serializedEvidence.includes("hunter2"),
  "repeatable evidence contains no secure value",
);
await writeFile(resolve(artifact, "result.json"), serializedEvidence);
assert.equal(stderr, "", `Rust server stderr was not quiet: ${stderr}`);
console.log(`rust values passed: ${artifact}`);
