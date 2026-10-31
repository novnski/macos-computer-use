// Rust AXPress migration E2E. Runs only in the SSD-backed test VM and proves that an observed
// element can be pressed once without taking focus, while invalid, replayed and expired authority
// never dispatch input. The fixture records delivery independently from the Rust server.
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
const artifact = resolve(root, `artifacts/rust-press-${Date.now()}`);
const privateDirectory = resolve(artifact, "private");
const traceFile = resolve(privateDirectory, "trace.jsonl");
const fixtureDirectory = resolve(artifact, "Batch Fixture.app");
const fixtureBinary = resolve(fixtureDirectory, "Contents/MacOS/batch-fixture");
const fixtureState = resolve(privateDirectory, "fixture.json");
const progressPath = resolve(artifact, "progress.json");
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
  count: number;
  panelOpen: boolean;
  events: { name: string; at: number }[];
};
type Observation = {
  observationId: string;
  expiresInMs: number;
  elements: {
    id: string;
    role?: string;
    title?: string;
    text?: string;
    identifier?: string;
    frame?: { x: number; y: number; width: number; height: number };
  }[];
};
type PressResult = {
  action: string;
  dispatched: boolean;
  requiresObservation: boolean;
  observationId?: string;
  expiresInMs?: number;
  elements?: Observation["elements"];
  effect?: {
    kind: "changed" | "unchanged";
    changedElements: number;
    settleMs?: number;
    settled?: boolean;
  };
};

const readState = async (): Promise<FixtureState> =>
  JSON.parse(await readFile(fixtureState, "utf8"));
const mark = (step: string) =>
  writeFile(
    progressPath,
    `${JSON.stringify({ step, at: new Date().toISOString() }, null, 2)}\n`,
  );
async function eventually<T>(
  read: () => Promise<T>,
  test: (value: T) => boolean,
  label: string,
  timeoutMs = 5_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let value = await read();
  while (Date.now() < deadline) {
    if (test(value)) return value;
    await Bun.sleep(25);
    value = await read();
  }
  throw new Error(`${label}: ${JSON.stringify(value)}`);
}

const userFront = frontmostApp();
const client = new Client({ name: "rust-press-e2e", version: "1" });
let fixture: BackgroundApp | undefined;
let observation!: Observation;
let result: PressResult | undefined;
let chainedResult: PressResult | undefined;
let openPanelResult: PressResult | undefined;
let closePanelResult: PressResult | undefined;
let delayedPanelResult: PressResult | undefined;
let delayedPanelElapsedMs = 0;
let replayText = "";
let expiredText = "";
let invalidText = "";
let concurrentOutcomes: { isError?: boolean; text: string }[] = [];
let stderr = "";
try {
  await mark("launching_fixture");
  fixture = await launchInBackground(
    fixtureDirectory,
    [fixtureState],
    async () =>
      existsSync(fixtureState)
        ? (JSON.parse(await readFile(fixtureState, "utf8")) as FixtureState).pid
        : undefined,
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
      MACOS_COMPUTER_USE_MIGRATION_OBSERVATION_TTL_MS: "750",
      MACOS_COMPUTER_USE_TRACE_FILE: traceFile,
      MACOS_COMPUTER_USE_LOG_STDERR: "0",
      MACOS_COMPUTER_USE_RUN_ID: "rust-press-e2e",
      MACOS_COMPUTER_USE_SUITE: "rust-press",
      MACOS_COMPUTER_USE_TASK_ID: "single-use-axpress",
      MACOS_COMPUTER_USE_EPISODE_ID: "single",
    }),
    stderr: "pipe",
  });
  transport.stderr?.on("data", (chunk) => {
    stderr += String(chunk);
  });
  await mark("connecting_server");
  await client.connect(transport);
  await mark("server_connected");

  const observe = async (): Promise<Observation> => {
    const response = await client.callTool(
      {
        name: "mcu_rust_observe",
        arguments: { app: bundleId, limit: 120, max_depth: 12 },
      },
      { timeout: 30_000 },
    );
    const text = response.content.find((item) => item.type === "text")?.text;
    assert.equal(response.isError, false, text ?? "observe returned no text");
    return rustObservation<Observation>(response);
  };
  const press = (observationId: string, elementId: string) =>
    client.callTool(
      {
        name: "mcu_rust_press",
        arguments: { observation_id: observationId, element_id: elementId },
      },
      { timeout: 30_000 },
    );

  await mark("observing_for_press");
  observation = await observe();
  await mark("observed_for_press");
  assert.match(observation.observationId, /^[0-9a-f-]{36}$/);
  assert.equal(observation.expiresInMs, 750);
  const increment = observation.elements.find(
    (element) => element.identifier === "batch.increment",
  );
  assert.equal(increment?.role, "AXButton");
  assert.equal(increment?.title, "Increment");
  assert.ok(
    increment?.frame && increment.frame.width > 0 && increment.frame.height > 0,
    `increment has a validated frame: ${JSON.stringify(increment)}`,
  );

  // A pre-dispatch refusal sends nothing and leaves the observation usable.
  await mark("refusing_unknown_element");
  const invalid = await press(observation.observationId, "r999999");
  await mark("unknown_element_refused");
  invalidText =
    invalid.content.find((item) => item.type === "text")?.text ?? "";
  assert.equal(invalid.isError, true, invalidText);
  assert.match(invalidText, /element_not_observed/);
  assert.equal((await readState()).count, 0);

  await mark("pressing_increment");
  const pressed = await press(observation.observationId, increment?.id ?? "");
  await mark("increment_pressed");
  const pressedText =
    pressed.content.find((item) => item.type === "text")?.text ?? "";
  assert.equal(pressed.isError, false, pressedText);
  result = JSON.parse(pressedText) as PressResult;
  assert.equal(result.dispatched, true);
  assert.equal(result.action, "AXPress");
  assert.equal(result.requiresObservation, false);
  assert.match(result.observationId ?? "", /^[0-9a-f-]{36}$/);
  assert.equal(result.expiresInMs, 750);
  assert.equal(result.effect?.kind, "changed");
  assert.ok(
    (result.effect?.changedElements ?? 0) > 0,
    JSON.stringify(result.effect),
  );
  assert.ok(
    result.elements?.some((element) => element.text === "Count: 1"),
    "paired successor observes Count: 1",
  );
  const afterPress = await eventually(
    readState,
    (state) => state.count === 1,
    "the real fixture received one AXPress",
  );
  assert.equal(
    afterPress.active,
    false,
    "AXPress kept the fixture in background",
  );

  await mark("replaying_consumed_observation");
  const replay = await press(observation.observationId, increment?.id ?? "");
  await mark("replay_refused");
  replayText = replay.content.find((item) => item.type === "text")?.text ?? "";
  assert.equal(replay.isError, true, replayText);
  assert.match(replayText, /stale_observation/);
  await Bun.sleep(200);
  assert.equal((await readState()).count, 1, "replay sent no second press");

  const successorIncrement = result.elements?.find(
    (element) => element.identifier === "batch.increment",
  );
  assert.ok(successorIncrement, "successor contains Increment");
  assert.equal(
    successorIncrement.id,
    increment?.id,
    "the same native element keeps its id in the successor",
  );
  await mark("pressing_from_successor");
  const chained = await press(
    result.observationId ?? "",
    successorIncrement?.id ?? "",
  );
  const chainedText =
    chained.content.find((item) => item.type === "text")?.text ?? "";
  assert.equal(chained.isError, false, chainedText);
  chainedResult = JSON.parse(chainedText) as PressResult;
  assert.equal(chainedResult.requiresObservation, false);
  assert.equal(chainedResult.effect?.kind, "changed");
  assert.ok(
    chainedResult.elements?.some((element) => element.text === "Count: 2"),
    "chained successor observes Count: 2",
  );
  await eventually(
    readState,
    (state) => state.count === 2,
    "the successor observation authorizes the next AXPress",
  );
  await mark("successor_press_completed");

  await mark("observing_for_expiry");
  const expiring = await observe();
  await mark("observed_for_expiry");
  const expiringIncrement = expiring.elements.find(
    (element) => element.identifier === "batch.increment",
  );
  assert.ok(expiringIncrement, "fresh observation contains Increment");
  await Bun.sleep(expiring.expiresInMs + 75);
  await mark("pressing_expired_observation");
  const expired = await press(
    expiring.observationId,
    expiringIncrement?.id ?? "",
  );
  await mark("expired_observation_refused");
  expiredText =
    expired.content.find((item) => item.type === "text")?.text ?? "";
  assert.equal(expired.isError, true, expiredText);
  assert.match(expiredText, /stale_observation/);
  assert.equal((await readState()).count, 2, "expired authority sent no press");

  // A racing loser is busy while the winner holds the action lock, or stale after consumption.
  // Either scheduling result must authorize exactly one native dispatch.
  await mark("observing_for_concurrent_press");
  const concurrent = await observe();
  const concurrentIncrement = concurrent.elements.find(
    (element) => element.identifier === "batch.increment",
  );
  assert.ok(concurrentIncrement, "concurrent observation contains Increment");
  await mark("racing_concurrent_presses");
  const concurrentResults = await Promise.all([
    press(concurrent.observationId, concurrentIncrement?.id ?? ""),
    press(concurrent.observationId, concurrentIncrement?.id ?? ""),
  ]);
  concurrentOutcomes = concurrentResults.map((response) => ({
    isError: response.isError,
    text: response.content.find((item) => item.type === "text")?.text ?? "",
  }));
  assert.equal(
    concurrentOutcomes.filter((outcome) => outcome.isError !== true).length,
    1,
    JSON.stringify(concurrentOutcomes),
  );
  assert.equal(
    concurrentOutcomes.filter(
      (outcome) =>
        outcome.isError === true &&
        /stale_observation|action_busy/.test(outcome.text),
    ).length,
    1,
    JSON.stringify(concurrentOutcomes),
  );
  const afterConcurrent = await eventually(
    readState,
    (state) => state.count === 3,
    "concurrent requests dispatched exactly one press",
  );
  const concurrentReplay = await press(
    concurrent.observationId,
    concurrentIncrement.id,
  );
  assert.equal(concurrentReplay.isError, true);
  assert.match(
    concurrentReplay.content.find((item) => item.type === "text")?.text ?? "",
    /stale_observation/,
  );
  assert.equal((await readState()).count, 3, "concurrent race sent no replay");
  assert.equal(
    afterConcurrent.events.filter((event) => event.name === "increment").length,
    3,
    "the fixture recorded one increment per distinct observation",
  );
  await mark("concurrent_press_guarded");

  const beforeDelayedPanel = await observe();
  const openPanel = beforeDelayedPanel.elements.find(
    (element) => element.identifier === "batch.open-panel",
  );
  assert.ok(openPanel, "main-window observation contains delayed Open panel");
  const delayedStarted = Date.now();
  const delayed = await press(
    beforeDelayedPanel.observationId,
    openPanel?.id ?? "",
  );
  delayedPanelElapsedMs = Date.now() - delayedStarted;
  const delayedText =
    delayed.content.find((item) => item.type === "text")?.text ?? "";
  assert.equal(delayed.isError, false, delayedText);
  delayedPanelResult = JSON.parse(delayedText) as PressResult;
  assert.equal(delayedPanelResult.effect?.kind, "changed");
  assert.equal(delayedPanelResult.effect?.settled, true);
  assert.ok((delayedPanelResult.effect?.settleMs ?? 0) >= 500);
  assert.ok(delayedPanelElapsedMs >= 500 && delayedPanelElapsedMs < 2_000);
  const delayedClose = delayedPanelResult.elements?.find(
    (element) => element.identifier === "batch.close-panel",
  );
  assert.ok(delayedClose, "settled successor includes delayed panel control");
  const delayedClosed = await press(
    delayedPanelResult.observationId ?? "",
    delayedClose?.id ?? "",
  );
  assert.equal(
    delayedClosed.isError,
    false,
    delayedClosed.content.find((item) => item.type === "text")?.text ?? "",
  );
  await eventually(
    readState,
    (state) => !state.panelOpen,
    "delayed fixture panel closed",
  );
  await mark("delayed_panel_successor_completed");

  // A paired read covers every app window, so a control opened in another panel is immediately
  // usable through the returned successor observation.
  const beforePanel = await observe();
  const openNow = beforePanel.elements.find(
    (element) => element.identifier === "batch.open-now",
  );
  assert.ok(openNow, "main-window observation contains Open now");
  const opened = await press(beforePanel.observationId, openNow?.id ?? "");
  const openedText =
    opened.content.find((item) => item.type === "text")?.text ?? "";
  assert.equal(opened.isError, false, openedText);
  openPanelResult = JSON.parse(openedText) as PressResult;
  assert.equal(openPanelResult.effect?.kind, "changed");
  assert.ok(
    openPanelResult.elements?.some(
      (element) =>
        element.role === "AXWindow" && element.title === "Batch Panel",
    ),
    "successor includes the newly opened panel window",
  );
  assert.equal(
    openPanelResult.elements?.find(
      (element) => element.identifier === "batch.open-now",
    )?.id,
    openNow?.id,
    "opening another window does not renumber the retained main-window control",
  );
  const closePanel = openPanelResult.elements?.find(
    (element) => element.identifier === "batch.close-panel",
  );
  assert.ok(
    closePanel,
    "successor includes the other window's Close panel control",
  );
  await eventually(
    readState,
    (state) => state.panelOpen,
    "fixture panel opened",
  );

  const closed = await press(
    openPanelResult.observationId ?? "",
    closePanel?.id ?? "",
  );
  const closedText =
    closed.content.find((item) => item.type === "text")?.text ?? "";
  assert.equal(closed.isError, false, closedText);
  closePanelResult = JSON.parse(closedText) as PressResult;
  assert.equal(closePanelResult.effect?.kind, "changed");
  assert.ok(
    !closePanelResult.elements?.some(
      (element) => element.title === "Batch Panel",
    ),
    "successor drops the closed panel",
  );
  await eventually(
    readState,
    (state) => !state.panelOpen,
    "fixture panel closed",
  );
  await mark("multi_window_successor_completed");
  assertUserFocusKept(userFront, "Rust AXPress");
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
const pressSpans = trace.filter(
  (event) =>
    event.event === "span_end" &&
    (event.fields as Record<string, unknown>)?.operation === "engine.press",
);
assert.equal(
  pressSpans.filter(
    (event) => (event.fields as Record<string, unknown>)?.outcome === "success",
  ).length,
  7,
  "trace records the serial chain, concurrent winner and immediate/delayed multi-window chains",
);
assert.ok(
  pressSpans.filter(
    (event) => (event.fields as Record<string, unknown>)?.outcome === "refused",
  ).length >= 4,
  "trace distinguishes pre-dispatch refusal, replay, expiry and concurrent loss",
);
const evidence = {
  outcome: "passed",
  fixturePid: fixture?.pid,
  observation,
  result,
  chainedResult,
  openPanelResult,
  closePanelResult,
  delayedPanelResult,
  delayedPanelElapsedMs,
  invalidText,
  replayText,
  expiredText,
  concurrentOutcomes,
  fixture: await readState(),
  traceEvents: trace.length,
};
await writeFile(
  resolve(artifact, "result.json"),
  `${JSON.stringify(evidence, null, 2)}\n`,
);
assert.equal(stderr, "", `Rust server stderr was not quiet: ${stderr}`);
console.log(`rust press passed: ${artifact}`);
