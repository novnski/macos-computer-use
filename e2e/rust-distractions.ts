// Rust foreign-window distraction E2E: action baselines, persistence, privacy and no focus change.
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
import {
  observationData,
  onScreenWindowState,
  processEnv,
} from "./rust-blockers-helpers.js";
import type { FixtureState, Observation } from "./rust-blockers-types.js";
import { migrationProbeEnvironment } from "./rust-environment.js";
import { signForTests } from "./sign.js";

const root = resolve(import.meta.dir, "..");
const artifact = resolve(root, `artifacts/rust-distractions-${Date.now()}`);
const privateDirectory = resolve(artifact, "private");
const traceFile = resolve(privateDirectory, "trace.jsonl");
const targetDirectory = resolve(artifact, "Rust Distraction Target.app");
const targetBinary = resolve(
  targetDirectory,
  "Contents/MacOS/rust-distraction-target",
);
const targetState = resolve(privateDirectory, "target.json");
const targetBundle =
  "dev.novnski.macos-computer-use.fixture.rust-distraction-target";
const foreignDirectory = resolve(artifact, "Rust Foreign Popup.app");
const foreignBinary = resolve(
  foreignDirectory,
  "Contents/MacOS/rust-foreign-popup",
);
const foreignState = resolve(privateDirectory, "foreign.json");
const foreignBundle =
  "dev.novnski.macos-computer-use.fixture.rust-distraction-foreign";
await mkdir(resolve(targetDirectory, "Contents/MacOS"), { recursive: true });
await mkdir(resolve(foreignDirectory, "Contents/MacOS"), { recursive: true });
await mkdir(privateDirectory, { recursive: true, mode: 0o700 });
await chmod(privateDirectory, 0o700);
for (const [source, output] of [
  ["e2e/RustBlockersFixture.swift", targetBinary],
  ["e2e/RustForeignModalFixture.swift", foreignBinary],
] as const) {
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
      output,
    ],
    { cwd: root, stdio: "inherit" },
  );
}
await writeFile(
  resolve(targetDirectory, "Contents/Info.plist"),
  `<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>${targetBundle}</string><key>CFBundleName</key><string>Rust Distraction Target</string><key>CFBundleExecutable</key><string>rust-distraction-target</string><key>CFBundlePackageType</key><string>APPL</string></dict></plist>`,
);
await writeFile(
  resolve(foreignDirectory, "Contents/Info.plist"),
  `<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>${foreignBundle}</string><key>CFBundleName</key><string>Rust Foreign Popup</string><key>CFBundleExecutable</key><string>rust-foreign-popup</string><key>CFBundlePackageType</key><string>APPL</string></dict></plist>`,
);
signForTests(targetDirectory);
signForTests(foreignDirectory);

const readTarget = async (): Promise<FixtureState> =>
  JSON.parse(await readFile(targetState, "utf8"));
const readForeign = async (): Promise<FixtureState> =>
  JSON.parse(await readFile(foreignState, "utf8"));
const textOf = (result: { content: { type: string; text?: string }[] }) =>
  result.content.find((item) => item.type === "text")?.text ?? "";

const userFront = frontmostApp();
let target: BackgroundApp | undefined;
let foreign: BackgroundApp | undefined;
let stderr = "";
let firstObservation: Observation | undefined;
let firstDistraction: Observation | undefined;
let persistentDistraction: Observation | undefined;
const client = new Client({ name: "rust-distractions-e2e", version: "1" });
try {
  target = await launchInBackground(targetDirectory, [targetState], async () =>
    existsSync(targetState) ? (await readTarget()).pid : undefined,
  );
  foreign = await launchInBackground(
    foreignDirectory,
    [foreignState],
    async () =>
      existsSync(foreignState) ? (await readForeign()).pid : undefined,
  );
  const transport = new StdioClientTransport({
    command: resolve(root, "dist/mcu-server"),
    env: migrationProbeEnvironment({
      ...processEnv(),
      MACOS_COMPUTER_USE_MIGRATION_PROBE: "1",
      MACOS_COMPUTER_USE_TRACE_FILE: traceFile,
      MACOS_COMPUTER_USE_LOG_STDERR: "0",
      MACOS_COMPUTER_USE_RUN_ID: "rust-distractions-e2e",
      MACOS_COMPUTER_USE_SUITE: "rust-distractions",
      MACOS_COMPUTER_USE_TASK_ID: "foreign-window-baseline",
      MACOS_COMPUTER_USE_EPISODE_ID: "single",
    }),
    stderr: "pipe",
  });
  transport.stderr?.on("data", (chunk) => {
    stderr += String(chunk);
  });
  await client.connect(transport);

  const initial = await client.callTool(
    {
      name: "mcu_rust_observe",
      arguments: { app: targetBundle, limit: 200, max_depth: 16 },
    },
    { timeout: 30_000 },
  );
  assert.equal(initial.isError, false, textOf(initial));
  // The shared blockers fixture opens its "Review before continuing" sheet at launch, and the
  // engine refuses input behind it (blocked_by_modal, docs/features/blockers.md item 14). Act on
  // the blocker itself, as that refusal says, so this suite exercises distractions.
  const launchSheet = observationData(initial);
  const sheetCancel = launchSheet.elements.find(
    (element) => element.title === "Cancel",
  );
  assert.ok(sheetCancel, "the fixture's launch sheet offers Cancel");
  const dismissed = await client.callTool(
    {
      name: "mcu_rust_press",
      arguments: {
        observation_id: launchSheet.observationId,
        element_id: sheetCancel.elementId,
      },
    },
    { timeout: 30_000 },
  );
  assert.equal(dismissed.isError, false, textOf(dismissed));
  const ready = await client.callTool(
    {
      name: "mcu_rust_observe",
      arguments: { app: targetBundle, limit: 200, max_depth: 16 },
    },
    { timeout: 30_000 },
  );
  assert.equal(ready.isError, false, textOf(ready));
  firstObservation = observationData(ready);
  assert.equal(firstObservation.distractions, undefined);
  const targetAction = firstObservation.elements.find(
    (element) => element.title === "Target Action",
  );
  assert.ok(targetAction);
  const firstAction = await client.callTool(
    {
      name: "mcu_rust_press",
      arguments: {
        observation_id: firstObservation.observationId,
        element_id: targetAction.elementId,
      },
    },
    { timeout: 30_000 },
  );
  assert.equal(firstAction.isError, false, textOf(firstAction));

  await writeFile(`${foreignState}.cmd`, "popup\n");
  const popupState = await onScreenWindowState(readForeign, 2);
  assert.ok(popupState.popupVisible, JSON.stringify(popupState));
  const distracted = await client.callTool(
    {
      name: "mcu_rust_observe",
      arguments: { app: targetBundle, limit: 200, max_depth: 16 },
    },
    { timeout: 30_000 },
  );
  const distractedText = textOf(distracted);
  assert.equal(distracted.isError, false, distractedText);
  firstDistraction = observationData(distracted);
  const newPopup = firstDistraction.distractions?.find(
    (item) =>
      item.ownerBundleId === foreignBundle &&
      item.title === "New foreign popup",
  );
  assert.ok(newPopup, JSON.stringify(firstDistraction.distractions));
  assert.equal(newPopup.kind, "foreign_window");
  assert.equal(newPopup.appearedAfterLastAction, true);
  assert.equal(newPopup.flaggedEarlier, undefined);
  assert.equal(newPopup.systemLookalike, false);
  assert.equal(newPopup.text, "");
  assert.deepEqual(newPopup.buttons, []);
  assert.equal(newPopup.overlapsTarget, true);
  assert.ok(distractedText.includes("possible distractions"));
  assert.ok(
    !JSON.stringify(firstDistraction).includes("foreign-popup-private-content"),
  );

  const nextAction = firstDistraction.elements.find(
    (element) => element.title === "Target Action",
  );
  assert.ok(nextAction);
  const secondAction = await client.callTool(
    {
      name: "mcu_rust_press",
      arguments: {
        observation_id: firstDistraction.observationId,
        element_id: nextAction.elementId,
      },
    },
    { timeout: 30_000 },
  );
  assert.equal(secondAction.isError, false, textOf(secondAction));
  const persisted = await client.callTool(
    {
      name: "mcu_rust_observe",
      arguments: { app: targetBundle, limit: 200, max_depth: 16 },
    },
    { timeout: 30_000 },
  );
  persistentDistraction = observationData(persisted);
  const flaggedPopup = persistentDistraction.distractions?.find(
    (item) => item.windowId === newPopup.windowId,
  );
  assert.ok(flaggedPopup, JSON.stringify(persistentDistraction.distractions));
  assert.equal(flaggedPopup.appearedAfterLastAction, false);
  assert.equal(flaggedPopup.flaggedEarlier, true);
  assert.equal((await readTarget()).actionCount, 2);
  assert.equal((await readTarget()).active, false);
  assert.equal((await readForeign()).active, false);
  assertUserFocusKept(userFront, "Rust distraction observations");
} finally {
  await client.close().catch(() => {});
  target?.kill();
  foreign?.kill();
  await Promise.race([
    target?.exited ?? Promise.resolve(),
    new Promise((resolveWait) => setTimeout(resolveWait, 5_000)),
  ]);
  await Promise.race([
    foreign?.exited ?? Promise.resolve(),
    new Promise((resolveWait) => setTimeout(resolveWait, 5_000)),
  ]);
}

await writeFile(
  resolve(artifact, "result.json"),
  `${JSON.stringify(
    {
      outcome: "passed",
      firstObservation,
      firstDistraction,
      persistentDistraction,
      targetState: existsSync(targetState) ? await readTarget() : undefined,
      foreignState: existsSync(foreignState) ? await readForeign() : undefined,
    },
    null,
    2,
  )}\n`,
);
assert.equal(stderr, "", `Rust server stderr was not quiet: ${stderr}`);
console.log(`rust distractions passed: ${artifact}`);
