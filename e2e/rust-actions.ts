// Rust allowlisted AX action E2E. Runs only in the SSD-backed test VM. The Batch Fixture's custom
// slider records AXIncrement/AXDecrement independently, while the Rust successor observation proves
// the scalar value and one-use authority contract.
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
const artifact = resolve(root, `artifacts/rust-actions-${Date.now()}`);
const privateDirectory = resolve(artifact, "private");
const traceFile = resolve(privateDirectory, "trace.jsonl");
const fixtureState = resolve(privateDirectory, "fixture.json");
const fixtureDirectory = resolve(artifact, "Batch Fixture.app");
const fixtureBinary = resolve(fixtureDirectory, "Contents/MacOS/batch-fixture");
const bundleId = "dev.novnski.macos-computer-use.fixture.batch";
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
await writeFile(
  resolve(fixtureDirectory, "Contents/Info.plist"),
  `<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>${bundleId}</string><key>CFBundleName</key><string>Batch Fixture</string><key>CFBundleExecutable</key><string>batch-fixture</string><key>CFBundlePackageType</key><string>APPL</string><key>NSHighResolutionCapable</key><true/></dict></plist>`,
);
signForTests(fixtureDirectory);

type FixtureState = {
  pid: number;
  active: boolean;
  stepSlider: number;
  events: { name: string; value?: number }[];
};
type Element = {
  id: string;
  role?: string;
  description?: string;
  identifier?: string;
  value?: string;
  secure: boolean;
  actions: string[];
};
type Observation = {
  observationId: string;
  elements: Element[];
};
type ActionResult = {
  action: string;
  dispatched: boolean;
  requiresObservation: boolean;
  observationId?: string;
  elements?: Element[];
  effect?: { kind: "changed" | "unchanged"; changedElements: number };
  elapsedMs: number;
};

const readState = async (): Promise<FixtureState> =>
  JSON.parse(await readFile(fixtureState, "utf8"));
async function eventually(
  test: (state: FixtureState) => boolean,
  label: string,
): Promise<FixtureState> {
  const deadline = Date.now() + 5_000;
  let state = await readState();
  while (Date.now() < deadline) {
    if (test(state)) return state;
    await Bun.sleep(25);
    state = await readState();
  }
  throw new Error(`${label}: ${JSON.stringify(state)}`);
}
const slider = (elements: Element[] | undefined) =>
  elements?.find((element) => element.identifier === "batch.step-slider");

const userFront = frontmostApp();
const client = new Client({ name: "rust-actions-e2e", version: "1" });
let fixture: BackgroundApp | undefined;
let observation!: Observation;
let incrementResult!: ActionResult;
let decrementResult!: ActionResult;
let replayText = "";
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
      MACOS_COMPUTER_USE_RUN_ID: "rust-actions-e2e",
      MACOS_COMPUTER_USE_SUITE: "rust-actions",
      MACOS_COMPUTER_USE_TASK_ID: "allowlisted-value-actions",
      MACOS_COMPUTER_USE_EPISODE_ID: "single",
    }),
    stderr: "pipe",
  });
  transport.stderr?.on("data", (chunk) => {
    stderr += String(chunk);
  });
  await client.connect(transport);
  const observe = await client.callTool(
    {
      name: "mcu_rust_observe",
      arguments: { app: bundleId, limit: 120, max_depth: 12 },
    },
    { timeout: 30_000 },
  );
  const observeText =
    observe.content.find((item) => item.type === "text")?.text ?? "";
  assert.equal(observe.isError, false, observeText);
  observation = rustObservation<Observation>(observe);
  const initial = slider(observation.elements);
  assert.equal(initial?.role, "AXSlider");
  assert.equal(initial?.description, "Output volume");
  assert.equal(initial?.secure, false);
  assert.equal(initial?.value, "0.75");
  assert.deepEqual(initial?.actions.sort(), ["AXDecrement", "AXIncrement"]);
  assert.ok(
    observation.elements
      .find((element) => element.identifier === "batch.increment")
      ?.actions.includes("AXPress"),
    "button exposes bounded AXPress action metadata",
  );

  const action = async (
    observationId: string,
    elementId: string,
    operation: "increment" | "decrement",
  ) =>
    client.callTool(
      {
        name: "mcu_rust_ax_action",
        arguments: {
          observation_id: observationId,
          element_id: elementId,
          action: operation,
        },
      },
      { timeout: 30_000 },
    );

  const increment = await action(
    observation.observationId,
    initial?.id ?? "",
    "increment",
  );
  const incrementText =
    increment.content.find((item) => item.type === "text")?.text ?? "";
  assert.equal(increment.isError, false, incrementText);
  incrementResult = JSON.parse(incrementText) as ActionResult;
  assert.equal(incrementResult.action, "AXIncrement");
  assert.equal(incrementResult.dispatched, true);
  assert.equal(incrementResult.requiresObservation, false);
  assert.equal(incrementResult.effect?.kind, "changed");
  assert.equal(slider(incrementResult.elements)?.value, "0.8125");
  await eventually(
    (state) => state.stepSlider === 0.8125,
    "fixture received AXIncrement",
  );

  const replay = await action(
    observation.observationId,
    initial?.id ?? "",
    "increment",
  );
  replayText = replay.content.find((item) => item.type === "text")?.text ?? "";
  assert.equal(replay.isError, true, replayText);
  assert.match(replayText, /stale_observation/);
  assert.equal((await readState()).stepSlider, 0.8125);

  const incremented = slider(incrementResult.elements);
  const decrement = await action(
    incrementResult.observationId ?? "",
    incremented?.id ?? "",
    "decrement",
  );
  const decrementText =
    decrement.content.find((item) => item.type === "text")?.text ?? "";
  assert.equal(decrement.isError, false, decrementText);
  decrementResult = JSON.parse(decrementText) as ActionResult;
  assert.equal(decrementResult.action, "AXDecrement");
  assert.equal(decrementResult.requiresObservation, false);
  assert.equal(decrementResult.effect?.kind, "changed");
  assert.equal(slider(decrementResult.elements)?.value, "0.75");
  const finalState = await eventually(
    (state) => state.stepSlider === 0.75,
    "successor received AXDecrement",
  );
  assert.deepEqual(
    finalState.events
      .filter((event) => event.name === "step_slider")
      .map((event) => event.value),
    [0.8125, 0.75],
  );
  assert.equal(finalState.active, false);
  assertUserFocusKept(userFront, "Rust allowlisted AX actions");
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
    (event.fields as Record<string, unknown>)?.operation === "engine.ax_action",
);
assert.equal(
  actionSpans.filter(
    (event) => (event.fields as Record<string, unknown>)?.outcome === "success",
  ).length,
  2,
);
assert.equal(
  actionSpans.filter(
    (event) => (event.fields as Record<string, unknown>)?.outcome === "refused",
  ).length,
  1,
);
await writeFile(
  resolve(artifact, "result.json"),
  `${JSON.stringify(
    {
      outcome: "passed",
      fixturePid: fixture?.pid,
      observation,
      incrementResult,
      decrementResult,
      replayText,
      fixture: await readState(),
      traceEvents: trace.length,
    },
    null,
    2,
  )}\n`,
);
assert.equal(stderr, "", `Rust server stderr was not quiet: ${stderr}`);
console.log(`rust actions passed: ${artifact}`);
