// Rust shortcut routing E2E. App-only shortcuts must press matching menu commands through AX,
// while observed background/foreground chords remain physical key routes with exact focus cleanup.
import assert from "node:assert/strict";
import {
  type ChildProcessWithoutNullStreams,
  execFileSync,
  spawn,
} from "node:child_process";
import { existsSync } from "node:fs";
import { chmod, mkdir, readFile, rename, writeFile } from "node:fs/promises";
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
  migrationProbeEnvironment,
  privateEngineEnvironment,
} from "./rust-environment.js";
import { rustObservation } from "./rust-observation-result.js";
import { signForTests } from "./sign.js";

const root = resolve(import.meta.dir, "..");
const artifact = resolve(root, `artifacts/rust-key-routing-${Date.now()}`);
const privateDirectory = resolve(artifact, "private");
const socketPath = resolve(privateDirectory, "engine.sock");
const readyPath = resolve(privateDirectory, "ready");
const stopPath = resolve(privateDirectory, "stop");
const operatorPath = resolve(privateDirectory, "operator-command.json");
const operatorTemp = `${operatorPath}.tmp`;
const policyPath = resolve(privateDirectory, "foreground-policy.json");
const fixtureState = resolve(privateDirectory, "fixture.json");
const fixtureDirectory = resolve(artifact, "Rust Key Fixture.app");
const fixtureBinary = resolve(
  fixtureDirectory,
  "Contents/MacOS/rust-key-fixture",
);
const bundleId = "dev.novnski.macos-computer-use.fixture.key-routing";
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
    "e2e/RustKeyFixture.swift",
    "-o",
    fixtureBinary,
  ],
  { cwd: root, stdio: "inherit" },
);
await writeFile(
  resolve(fixtureDirectory, "Contents/Info.plist"),
  `<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>${bundleId}</string><key>CFBundleName</key><string>Rust Key Fixture</string><key>CFBundleExecutable</key><string>rust-key-fixture</string><key>CFBundlePackageType</key><string>APPL</string></dict></plist>`,
);
signForTests(fixtureDirectory);

type KeyEvent = {
  kind: "key_down" | "key_up";
  keyCode: number;
  active: boolean;
  flags: number;
};
type FixtureState = {
  pid: number;
  active: boolean;
  focus: string;
  events: KeyEvent[];
  localEvents: KeyEvent[];
  menuInvocations: number;
  activatingMenuInvocations: number;
  sequenceMenuInvocations: number;
};
type Observation = { observationId: string };
type KeyResult = {
  action: string;
  dispatched: boolean;
  requiresObservation?: boolean;
  observationId?: string;
  elements?: unknown[];
  effect?: { kind: string; settled: boolean; settleMs: number };
  postReadError?: string;
  keyRoute?: {
    route: "menu" | "background_event" | "foreground_session";
    menuPath?: string[];
    targetWasBackground: boolean;
    frontmostChanged: boolean;
  };
  foregroundLease?: {
    targetPid: number;
    previousPid?: number;
    activated: boolean;
    restored: boolean;
  };
};
const assertNoAuthority = (result: KeyResult, label: string) => {
  assert.equal(result.dispatched, true, `${label}: dispatched`);
  assert.equal(
    result.requiresObservation,
    true,
    `${label}: fresh observe required`,
  );
  assert.equal(result.observationId, undefined, `${label}: no successor ID`);
  assert.equal(result.elements, undefined, `${label}: no successor rows`);
  assert.equal(result.effect?.kind, "unchanged", `${label}: unchanged effect`);
  assert.equal(result.effect?.settled, false, `${label}: unsettled cap`);
  assert.equal(result.postReadError, undefined, `${label}: healthy read`);
};
type OperatorStatus = {
  paused?: boolean;
  foregroundPolicy?: { mode?: string };
  focusGuard?: {
    events?: { kind: string; targetPid: number; restored?: boolean }[];
  };
};
const processEnv = () =>
  Object.fromEntries(
    Object.entries(process.env).filter(
      (entry): entry is [string, string] => entry[1] !== undefined,
    ),
  );
const readState = async (): Promise<FixtureState> =>
  JSON.parse(await readFile(fixtureState, "utf8"));
async function eventually<T>(
  read: () => Promise<T>,
  test: (value: T) => boolean,
  label: string,
  timeoutMs = 8_000,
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
const childExit = (child: ChildProcessWithoutNullStreams) =>
  new Promise<number | null>((resolveExit) =>
    child.once("exit", (code) => resolveExit(code)),
  );
const resultText = (result: { content: { type: string; text?: string }[] }) =>
  result.content.find((item) => item.type === "text")?.text ?? "";

const userFront = frontmostApp();
let fixture: BackgroundApp | undefined;
let app: ChildProcessWithoutNullStreams | undefined;
let appStderr = "";
let serverStderr = "";
let hostExit: number | null = null;
const client = new Client({ name: "rust-key-routing", version: "1" });
const transport = new StdioClientTransport({
  command: resolve(root, "dist/mcu-server"),
  env: migrationProbeEnvironment({
    ...processEnv(),
    MACOS_COMPUTER_USE_RUST_CONNECTED_SERVER: "1",
    MACOS_COMPUTER_USE_ENGINE_SOCKET: socketPath,
    MACOS_COMPUTER_USE_ENGINE_SESSION_ID: "key-routing-session",
    MACOS_COMPUTER_USE_LOG_STDERR: "0",
  }),
  stderr: "pipe",
});
const records: Record<string, unknown>[] = [];
try {
  fixture = await launchInBackground(
    fixtureDirectory,
    [fixtureState],
    async () =>
      existsSync(fixtureState) ? (await readState()).pid : undefined,
  );
  app = spawn(resolve(root, "dist/mcu-app"), ["--engine-host"], {
    cwd: root,
    env: privateEngineEnvironment(
      root,
      {
        ...processEnv(),
        MACOS_COMPUTER_USE_RUST_APP_PREVIEW: "1",
        MACOS_COMPUTER_USE_ENGINE_SOCKET: socketPath,
        MACOS_COMPUTER_USE_READY_FILE: readyPath,
        MACOS_COMPUTER_USE_STOP_FILE: stopPath,
        MACOS_COMPUTER_USE_OPERATOR_CONTROL_FILE: operatorPath,
        MACOS_COMPUTER_USE_FOREGROUND_POLICY_FILE: policyPath,
        MACOS_COMPUTER_USE_LOG_STDERR: "0",
      },
      "engine-host",
    ),
    stdio: ["pipe", "pipe", "pipe"],
  });
  app.stderr.on("data", (chunk) => {
    appStderr += String(chunk);
  });
  transport.stderr?.on("data", (chunk) => {
    serverStderr += String(chunk);
  });
  await eventually(
    async () => existsSync(readyPath) && existsSync(socketPath),
    Boolean,
    "key-routing host readiness",
  );
  await client.connect(transport);
  assert.ok(userFront.pid > 0 && userFront.bundleId.length > 0);
  execFileSync("open", ["-b", userFront.bundleId]);
  await eventually(
    async () => frontmostApp(),
    (front) => front.pid === userFront.pid,
    "stable user foreground before key routing",
  );

  const call = (arguments_: Record<string, unknown>) =>
    client.callTool(
      { name: "mcu_rust_press_key", arguments: arguments_ },
      { timeout: 30_000 },
    );
  const observe = async (): Promise<Observation> => {
    const result = await client.callTool(
      {
        name: "mcu_rust_observe",
        arguments: { app: bundleId, limit: 80, max_depth: 10 },
      },
      { timeout: 30_000 },
    );
    const text = resultText(result);
    assert.equal(result.isError, false, text);
    return rustObservation<Observation>(result);
  };
  const operatorStatus = async (): Promise<OperatorStatus> => {
    const result = await client.callTool(
      { name: "mcu_rust_operator_status", arguments: {} },
      { timeout: 30_000 },
    );
    const text = resultText(result);
    assert.equal(result.isError, false, text);
    return JSON.parse(text) as OperatorStatus;
  };
  const command = async (value: Record<string, unknown>) => {
    await writeFile(operatorTemp, `${JSON.stringify(value)}\n`);
    await rename(operatorTemp, operatorPath);
    await eventually(
      async () => existsSync(operatorPath),
      (exists) => !exists,
      `operator command ${String(value.action)}`,
    );
  };

  const neither = await call({ key: "cmd+shift+u" });
  const neitherText = resultText(neither);
  assert.equal(neither.isError, true, neitherText);
  assert.match(neitherText, /invalid_input/);

  const unknown = await call({ app: bundleId, key: "cmd+shift+u" });
  const unknownText = resultText(unknown);
  assert.equal(unknown.isError, true, unknownText);
  assert.match(unknownText, /menu_shortcut_not_found/);

  const disabled = await call({ app: bundleId, key: "cmd+shift+d" });
  const disabledText = resultText(disabled);
  assert.equal(disabled.isError, true, disabledText);
  assert.match(disabledText, /menu_item_disabled/);

  const invalidDuration = await call({
    app: bundleId,
    key: "cmd+shift+m",
    duration_ms: 1,
  });
  const invalidDurationText = resultText(invalidDuration);
  assert.equal(invalidDuration.isError, true, invalidDurationText);
  assert.match(invalidDurationText, /invalid_input/);

  const invalidForeground = await call({
    app: bundleId,
    key: "cmd+shift+m",
    foreground: "lease",
  });
  const invalidForegroundText = resultText(invalidForeground);
  assert.equal(invalidForeground.isError, true, invalidForegroundText);
  assert.match(invalidForegroundText, /invalid_input/);

  const frontBeforeMenu = frontmostApp();
  const stateBeforeMenu = await readState();
  assert.notEqual(
    frontBeforeMenu.pid,
    fixture.pid,
    JSON.stringify(frontBeforeMenu),
  );
  assert.equal(stateBeforeMenu.active, false, JSON.stringify(stateBeforeMenu));

  const menu = await call({ app: bundleId, key: "command+shift+m" });
  const menuText = resultText(menu);
  assert.equal(menu.isError, false, menuText);
  const menuResult = JSON.parse(menuText) as KeyResult;
  assert.equal(menuResult.action, "AXMenuItemPress");
  assert.equal(menuResult.dispatched, true);
  assert.equal(menuResult.keyRoute?.route, "menu");
  assert.deepEqual(menuResult.keyRoute?.menuPath, [
    "Actions",
    "Record Menu Shortcut",
  ]);
  assert.equal(menuResult.keyRoute?.targetWasBackground, true);
  const menuState = await eventually(
    readState,
    (state) => state.menuInvocations === 1,
    "background menu shortcut",
  );
  assert.deepEqual(menuState.events, []);
  assert.equal(menuState.active, false);
  assertUserFocusKept(userFront, "background Rust menu shortcut");

  await command({ action: "pause" });
  const pausedMenu = await call({ app: bundleId, key: "cmd+shift+m" });
  const pausedMenuText = resultText(pausedMenu);
  assert.equal(pausedMenu.isError, true, pausedMenuText);
  assert.match(pausedMenuText, /operator_paused/);
  assert.equal((await readState()).menuInvocations, 1);
  await command({ action: "resume" });
  await eventually(
    operatorStatus,
    (status) => status.paused === false,
    "operator resumed after menu refusal",
  );

  const sequence = await call({ app: bundleId, key: "cmd+k cmd+t" });
  const sequenceText = resultText(sequence);
  assert.equal(sequence.isError, false, sequenceText);
  const sequenceResult = JSON.parse(sequenceText) as KeyResult;
  assert.equal(sequenceResult.keyRoute?.route, "menu");
  assert.deepEqual(sequenceResult.keyRoute?.menuPath, [
    "Actions",
    "Sequence Command [⌘K ⌘T]",
  ]);
  await eventually(
    readState,
    (state) => state.sequenceMenuInvocations === 1,
    "title-encoded sequence menu shortcut",
  );

  const activating = await call({ app: bundleId, key: "cmd+shift+a" });
  const activatingText = resultText(activating);
  assert.equal(activating.isError, false, activatingText);
  await eventually(
    readState,
    (state) => state.activatingMenuInvocations === 1,
    "activating menu command ran",
  );
  await eventually(
    async () => frontmostApp(),
    (front) => front.pid === userFront.pid,
    "focus guard restored the user after a menu command activated its app",
  );
  const focusStatus = await eventually(
    operatorStatus,
    (status) =>
      status.focusGuard?.events?.some(
        (event) =>
          event.kind === "target_self_activated" &&
          event.targetPid === fixture?.pid &&
          event.restored === true,
      ) === true,
    "activating menu command focus-guard event",
  );

  const backgroundObservation = await observe();
  const background = await call({
    observation_id: backgroundObservation.observationId,
    key: "cmd+shift+b",
  });
  const backgroundText = resultText(background);
  assert.equal(background.isError, false, backgroundText);
  const backgroundResult = JSON.parse(backgroundText) as KeyResult;
  assert.equal(backgroundResult.keyRoute?.route, "background_event");
  assertNoAuthority(backgroundResult, "background shortcut");
  const backgroundState = await eventually(
    readState,
    (state) => state.localEvents.length === 2,
    "observed background letter chord",
  );
  assert.deepEqual(
    backgroundState.localEvents.map((event) => [
      event.kind,
      event.keyCode,
      event.active,
    ]),
    [
      ["key_down", 11, false],
      ["key_up", 11, false],
    ],
  );
  assert.ok((backgroundState.localEvents[0]?.flags ?? 0) & 0x0010_0000);
  assert.ok((backgroundState.localEvents[0]?.flags ?? 0) & 0x0002_0000);
  assert.equal(backgroundState.menuInvocations, 1);

  const bothObservation = await observe();
  const both = await call({
    observation_id: bothObservation.observationId,
    app: bundleId,
    key: "cmd+shift+m",
  });
  const bothText = resultText(both);
  assert.equal(both.isError, true, bothText);
  assert.match(bothText, /invalid_input/);

  const foregroundObservation = await observe();
  const denied = await call({
    observation_id: foregroundObservation.observationId,
    key: "cmd+shift+b",
    foreground: "lease",
  });
  const deniedText = resultText(denied);
  assert.equal(denied.isError, true, deniedText);
  assert.match(deniedText, /foreground_blocked_by_policy/);
  assert.equal((await readState()).localEvents.length, 2);

  await command({
    action: "set_foreground_policy",
    mode: "always",
    idle_seconds: 30,
  });
  await eventually(
    operatorStatus,
    (status) => status.foregroundPolicy?.mode === "always",
    "always policy applied",
  );
  const foreground = await call({
    observation_id: foregroundObservation.observationId,
    key: "cmd+shift+b",
    foreground: "lease",
  });
  const foregroundText = resultText(foreground);
  assert.equal(foreground.isError, false, foregroundText);
  const foregroundResult = JSON.parse(foregroundText) as KeyResult;
  assert.equal(foregroundResult.keyRoute?.route, "foreground_session");
  assertNoAuthority(foregroundResult, "foreground shortcut");
  assert.equal(foregroundResult.foregroundLease?.targetPid, fixture.pid);
  assert.equal(foregroundResult.foregroundLease?.previousPid, userFront.pid);
  assert.equal(foregroundResult.foregroundLease?.restored, true);
  const foregroundState = await eventually(
    readState,
    (state) => state.localEvents.length === 4,
    "foreground letter chord",
  );
  assert.deepEqual(
    foregroundState.localEvents
      .slice(2)
      .map((event) => [event.kind, event.keyCode, event.active]),
    [
      ["key_down", 11, true],
      ["key_up", 11, true],
    ],
  );
  assertUserFocusKept(userFront, "foreground Rust shortcut lease");

  records.push({
    unknownText,
    neitherText,
    disabledText,
    invalidDurationText,
    invalidForegroundText,
    frontBeforeMenu,
    stateBeforeMenu,
    menuResult,
    pausedMenuText,
    sequenceResult,
    focusStatus,
    backgroundResult,
    bothText,
    deniedText,
    foregroundResult,
    foregroundState,
  });
  await client.callTool(
    { name: "mcu_rust_turn_ended", arguments: {} },
    { timeout: 30_000 },
  );
  await client.close();
  const exitPromise = childExit(app);
  await writeFile(stopPath, "stop\n");
  hostExit = await Promise.race([
    exitPromise,
    new Promise<never>((_, rejectExit) =>
      setTimeout(
        () => rejectExit(new Error("key-routing host did not exit")),
        5_000,
      ),
    ),
  ]);
  assert.equal(hostExit, 0);
  assert.equal(existsSync(socketPath), false);
} finally {
  await client.close().catch(() => {});
  if (app && app.exitCode === null) app.kill("SIGTERM");
  fixture?.kill();
  await Promise.race([
    fixture?.exited ?? Promise.resolve(),
    new Promise((resolveWait) => setTimeout(resolveWait, 5_000)),
  ]);
  if (userFront.bundleId) execFileSync("open", ["-b", userFront.bundleId]);
}

assert.equal(appStderr, "");
assert.equal(serverStderr, "");
await writeFile(
  resolve(artifact, "result.json"),
  `${JSON.stringify(
    {
      outcome: "passed",
      userFront,
      records,
      hostExit,
      socketRemoved: !existsSync(socketPath),
    },
    null,
    2,
  )}\n`,
);
console.log(`rust key routing passed: ${artifact}`);
