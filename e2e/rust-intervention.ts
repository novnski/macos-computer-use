// Rust per-app intervention E2E. Runs only in the SSD-backed test VM. A separate helper process
// posts real OS-delivered input to the fixture; no worker test bypass or physical input is used.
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
const artifact = resolve(root, `artifacts/rust-intervention-${Date.now()}`);
const privateDirectory = resolve(artifact, "private");
const traceFile = resolve(privateDirectory, "trace.jsonl");
const fixtureState = resolve(privateDirectory, "fixture.json");
const fixtureDirectory = resolve(artifact, "Batch Fixture.app");
const fixtureBinary = resolve(fixtureDirectory, "Contents/MacOS/batch-fixture");
const injector = resolve(artifact, "external-input");
const bundleId = "dev.novnski.macos-computer-use.fixture.rust-intervention";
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
    "e2e/BatchFixture.swift",
    "-o",
    fixtureBinary,
  ],
  { cwd: root, stdio: "inherit" },
);
execFileSync("xcrun", ["swiftc", "e2e/ExternalInput.swift", "-o", injector], {
  cwd: root,
  stdio: "inherit",
});
await writeFile(
  resolve(fixtureDirectory, "Contents/Info.plist"),
  `<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>${bundleId}</string><key>CFBundleName</key><string>Batch Fixture</string><key>CFBundleExecutable</key><string>batch-fixture</string><key>CFBundlePackageType</key><string>APPL</string></dict></plist>`,
);
signForTests(fixtureDirectory);

type Intervention = {
  pid: number;
  available: boolean;
  generation: string;
  requiresRequery: boolean;
  quietRemainingMs: number;
  lastSource: string;
};
type Observation = {
  observationId: string;
  app: { pid: number; active: boolean };
  intervention: Intervention;
  elements: { id: string; identifier?: string; title?: string }[];
};
type FixtureState = { pid: number; active: boolean; count: number };

const readState = async (): Promise<FixtureState> =>
  JSON.parse(await readFile(fixtureState, "utf8"));
const userFront = frontmostApp();
const client = new Client({ name: "rust-intervention-e2e", version: "1" });
let fixture: BackgroundApp | undefined;
let initial!: Observation;
let duringQuiet!: Observation;
let fresh!: Observation;
let activeRefusal = "";
let requeryRefusal = "";
let pressResult = "";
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
      MACOS_COMPUTER_USE_RUN_ID: "rust-intervention-e2e",
      MACOS_COMPUTER_USE_SUITE: "rust-intervention",
      MACOS_COMPUTER_USE_TASK_ID: "external-input-invalidates-observation",
      MACOS_COMPUTER_USE_EPISODE_ID: "single",
    }),
    stderr: "pipe",
  });
  transport.stderr?.on("data", (chunk) => {
    stderr += String(chunk);
  });
  await client.connect(transport);

  const observe = async (): Promise<Observation> => {
    const response = await client.callTool(
      {
        name: "mcu_rust_observe",
        arguments: { app: bundleId, limit: 80, max_depth: 10 },
      },
      { timeout: 30_000 },
    );
    const text = response.content.find((item) => item.type === "text")?.text;
    assert.equal(response.isError, false, text ?? "observe returned no text");
    return rustObservation<Observation>(response);
  };
  const press = (observation: Observation) => {
    const button = observation.elements.find(
      (element) => element.identifier === "batch.increment",
    );
    assert.ok(button, JSON.stringify(observation.elements));
    return client.callTool(
      {
        name: "mcu_rust_press",
        arguments: {
          observation_id: observation.observationId,
          element_id: button.id,
        },
      },
      { timeout: 30_000 },
    );
  };

  initial = await observe();
  assert.equal(initial.app.pid, fixture.pid);
  assert.equal(initial.app.active, false);
  assert.equal(initial.intervention.available, true);
  assert.equal(initial.intervention.requiresRequery, false);
  assert.equal(initial.intervention.lastSource, "none");
  const initialGeneration = initial.intervention.generation;

  execFileSync(injector, [String(fixture.pid)]);
  const inputDeadline = Date.now() + 5_000;
  duringQuiet = await observe();
  while (duringQuiet.intervention.lastSource !== "external_process") {
    assert.ok(
      Date.now() < inputDeadline,
      JSON.stringify(duringQuiet.intervention),
    );
    await Bun.sleep(25);
    duringQuiet = await observe();
  }
  assert.notEqual(duringQuiet.intervention.generation, initialGeneration);
  assert.equal(duringQuiet.intervention.requiresRequery, true);
  assert.ok(duringQuiet.intervention.quietRemainingMs > 0);

  const active = await press(duringQuiet);
  activeRefusal =
    active.content.find((item) => item.type === "text")?.text ?? "";
  assert.equal(active.isError, true, activeRefusal);
  assert.match(activeRefusal, /user_interaction_active/);
  assert.equal(
    (await readState()).count,
    0,
    "quiet-period refusal sent nothing",
  );

  await Bun.sleep(duringQuiet.intervention.quietRemainingMs + 150);
  const requery = await press(duringQuiet);
  requeryRefusal =
    requery.content.find((item) => item.type === "text")?.text ?? "";
  assert.equal(requery.isError, true, requeryRefusal);
  assert.match(requeryRefusal, /user_intervention_requires_observation/);
  assert.equal((await readState()).count, 0, "stale generation sent nothing");

  fresh = await observe();
  assert.equal(fresh.intervention.available, true);
  assert.equal(fresh.intervention.requiresRequery, false);
  assert.equal(fresh.intervention.quietRemainingMs, 0);
  const pressed = await press(fresh);
  pressResult =
    pressed.content.find((item) => item.type === "text")?.text ?? "";
  assert.equal(pressed.isError, false, pressResult);
  const countDeadline = Date.now() + 5_000;
  while ((await readState()).count !== 1) {
    assert.ok(Date.now() < countDeadline, JSON.stringify(await readState()));
    await Bun.sleep(25);
  }
  assert.equal((await readState()).active, false);
  assertUserFocusKept(userFront, "Rust intervention monitor");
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
const actionSpans = trace.filter(
  (event) =>
    event.event === "span_end" &&
    (event.fields as Record<string, unknown>)?.operation === "engine.press",
);
assert.equal(actionSpans.length, 3);
assert.equal(
  actionSpans.filter(
    (event) => (event.fields as Record<string, unknown>)?.outcome === "refused",
  ).length,
  2,
);
assert.equal(stderr, "", `Rust server stderr was not quiet: ${stderr}`);
await writeFile(
  resolve(artifact, "result.json"),
  `${JSON.stringify(
    {
      outcome: "passed",
      evidence:
        "OS-delivered input from a separate process; physical hardware was not exercised",
      initial,
      duringQuiet,
      activeRefusal,
      requeryRefusal,
      fresh,
      pressResult: JSON.parse(pressResult),
      fixture: await readState(),
      actionSpans,
      traceEvents: trace.length,
    },
    null,
    2,
  )}\n`,
);
console.log(`rust intervention passed: ${artifact}`);
