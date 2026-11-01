// Rust Accessibility traversal-budget E2E. Runs only in the SSD-backed test VM. A native element
// whose only child is itself must be emitted once—not repeated until the node cap—and the bounded
// walk must preserve the user's foreground app.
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
const artifact = resolve(root, `artifacts/rust-read-budget-${Date.now()}`);
const privateDirectory = resolve(artifact, "private");
const traceFile = resolve(privateDirectory, "trace.jsonl");
const fixtureState = resolve(privateDirectory, "fixture.json");
const fixtureDirectory = resolve(artifact, "Rust Read Budget Fixture.app");
const fixtureBinary = resolve(
  fixtureDirectory,
  "Contents/MacOS/rust-read-budget-fixture",
);
const bundleId = "dev.novnski.macos-computer-use.fixture.rust-read-budget";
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
  `<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>${bundleId}</string><key>CFBundleName</key><string>Rust Read Budget Fixture</string><key>CFBundleExecutable</key><string>rust-read-budget-fixture</string><key>CFBundlePackageType</key><string>APPL</string></dict></plist>`,
);
signForTests(fixtureDirectory);

type FixtureState = { pid: number; active: boolean; mode: string };
type Observation = {
  app: { pid: number; active: boolean };
  elements: { id: string; description?: string; identifier?: string }[];
  truncated: boolean;
  elapsedMs: number;
  appUnresponsive?: { timedOutReads: number; stopped: boolean };
};
const readState = async (): Promise<FixtureState> =>
  JSON.parse(await readFile(fixtureState, "utf8"));

const userFront = frontmostApp();
const client = new Client({ name: "rust-read-budget-e2e", version: "1" });
let fixture: BackgroundApp | undefined;
let observation!: Observation;
let stderr = "";
const scenarios: Record<string, unknown> = {};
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
      MACOS_COMPUTER_USE_RUN_ID: "rust-read-budget-e2e",
      MACOS_COMPUTER_USE_SUITE: "rust-read-budget",
      MACOS_COMPUTER_USE_TASK_ID: "cyclic-accessibility-tree",
      MACOS_COMPUTER_USE_EPISODE_ID: "single",
    }),
    stderr: "pipe",
  });
  transport.stderr?.on("data", (chunk) => {
    stderr += String(chunk);
  });
  await client.connect(transport);
  const observe = () =>
    client.callTool(
      {
        name: "mcu_rust_observe",
        arguments: { app: bundleId, limit: 50, max_depth: 32 },
      },
      { timeout: 30_000 },
    );
  const mode = async (value: string) => {
    await writeFile(`${fixtureState}.cmd`, `${value}\n`);
    const deadline = Date.now() + 3_000;
    while ((await readState()).mode !== value) {
      if (Date.now() >= deadline) throw new Error(`mode ${value} not applied`);
      await Bun.sleep(25);
    }
  };
  const response = await observe();
  const text =
    response.content.find((item) => item.type === "text")?.text ?? "";
  assert.equal(response.isError, false, text);
  observation = rustObservation<Observation>(response);
  assert.equal(observation.app.pid, fixture.pid);
  assert.equal(observation.app.active, false);
  const cycles = observation.elements.filter(
    (element) => element.identifier === "rust.read-budget.cycle",
  );
  assert.equal(cycles.length, 1, JSON.stringify(observation.elements));
  assert.ok(
    observation.elements.length < 20,
    `cycle did not fill the 50-node cap: ${observation.elements.length}`,
  );
  assert.equal(
    observation.truncated,
    false,
    "cycle alone does not imply truncation",
  );
  assert.ok(
    observation.elapsedMs < 3_000,
    `bounded walk took ${observation.elapsedMs} ms`,
  );
  await mode("slow");
  const slowStarted = Date.now();
  const slowResponse = await observe();
  const slowText =
    slowResponse.content.find((item) => item.type === "text")?.text ?? "";
  assert.equal(slowResponse.isError, false, slowText);
  const slow = rustObservation<Observation>(slowResponse);
  assert.ok(
    slow.elements.some(
      (element) => element.identifier === "rust.read-budget.slow",
    ),
    JSON.stringify(slow),
  );
  assert.equal(slow.appUnresponsive, undefined);
  const slowWallMs = Date.now() - slowStarted;
  assert.ok(slowWallMs < 5_000);
  scenarios.slow = { wallMs: slowWallMs, observation: slow };

  await mode("partial");
  const partialStarted = Date.now();
  const partialResponse = await observe();
  const partialText =
    partialResponse.content.find((item) => item.type === "text")?.text ?? "";
  assert.equal(partialResponse.isError, false, partialText);
  const partial = rustObservation<Observation>(partialResponse);
  assert.deepEqual(partial.appUnresponsive, {
    timedOutReads: 3,
    stopped: true,
  });
  assert.equal(partial.truncated, true);
  assert.ok(
    partial.elements.some(
      (element) => element.identifier === "rust.read-budget.cycle",
    ),
  );
  assert.equal(
    partial.elements.some((element) =>
      element.identifier?.startsWith("rust.read-budget.hung"),
    ),
    false,
  );
  const partialWallMs = Date.now() - partialStarted;
  assert.ok(partialWallMs < 9_000);
  scenarios.partial = { wallMs: partialWallMs, observation: partial };

  process.kill(fixture.pid, "SIGSTOP");
  const stoppedStarted = Date.now();
  try {
    const stopped = await observe();
    const stoppedText =
      stopped.content.find((item) => item.type === "text")?.text ?? "";
    assert.equal(stopped.isError, true, stoppedText);
    assert.match(stoppedText, /app_unresponsive/);
    const stoppedWallMs = Date.now() - stoppedStarted;
    assert.ok(stoppedWallMs < 18_000);
    scenarios.stopped = { wallMs: stoppedWallMs, error: stoppedText };
  } finally {
    process.kill(fixture.pid, "SIGCONT");
  }
  assertUserFocusKept(userFront, "Rust cyclic Accessibility observation");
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
      (event.fields as Record<string, unknown>)?.elements ===
        observation.elements.length,
  ),
  "trace records only the bounded element count",
);
await writeFile(
  resolve(artifact, "result.json"),
  `${JSON.stringify(
    {
      outcome: "passed",
      fixturePid: fixture?.pid,
      observation,
      scenarios,
      fixture: await readState(),
      traceEvents: trace.length,
    },
    null,
    2,
  )}\n`,
);
assert.equal(stderr, "", `Rust server stderr was not quiet: ${stderr}`);
console.log(`rust read budget passed: ${artifact}`);
