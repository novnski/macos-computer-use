// App-owned Rust background focus-guard E2E. A native fixture self-activates after an AX action;
// the guard must restore the previous app, then preserve a later activation outside its causal window.
import assert from "node:assert/strict";
import {
  type ChildProcessWithoutNullStreams,
  execFileSync,
  spawn,
} from "node:child_process";
import { existsSync } from "node:fs";
import { chmod, copyFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import {
  type BackgroundApp,
  frontmostApp,
  launchInBackground,
} from "./focus-guard.js";
import {
  appBinary,
  migrationProbeEnvironment,
  privateEngineEnvironment,
} from "./rust-environment.js";
import { rustObservation } from "./rust-observation-result.js";
import { signForTests } from "./sign.js";

const root = resolve(import.meta.dir, "..");
const artifact = resolve(root, `artifacts/rust-focus-guard-${Date.now()}`);
const privateDirectory = resolve(artifact, "private");
const socketPath = resolve(privateDirectory, "engine.sock");
const readyPath = resolve(privateDirectory, "ready");
const stopPath = resolve(privateDirectory, "stop");
const appTrace = resolve(privateDirectory, "app-trace.jsonl");
const fixtureDirectory = resolve(artifact, "Focus Activator.app");
const fixtureBinary = resolve(
  fixtureDirectory,
  "Contents/MacOS/focus-activator",
);
const bundleId = "dev.novnski.macos-computer-use.fixture.agent-desk.activator";
const fixtureState = resolve(artifact, `${bundleId}.state.json`);
const commandPath = `${fixtureState}.cmd`;
await mkdir(resolve(fixtureDirectory, "Contents/MacOS"), { recursive: true });
await mkdir(privateDirectory, { recursive: true, mode: 0o700 });
await chmod(privateDirectory, 0o700);
const fixtureMain = resolve(privateDirectory, "main.swift");
await copyFile(resolve(root, "e2e/AgentDeskFixture.swift"), fixtureMain);
execFileSync(
  "xcrun",
  [
    "swiftc",
    "-swift-version",
    "5",
    "-framework",
    "AppKit",
    "-framework",
    "CoreGraphics",
    fixtureMain,
    "e2e/AgentDeskGeometry.swift",
    "-o",
    fixtureBinary,
  ],
  { cwd: root, stdio: "inherit" },
);
await writeFile(
  resolve(fixtureDirectory, "Contents/Info.plist"),
  `<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>${bundleId}</string><key>CFBundleName</key><string>Focus Activator</string><key>CFBundleExecutable</key><string>focus-activator</string><key>CFBundlePackageType</key><string>APPL</string></dict></plist>`,
);
signForTests(fixtureDirectory);

type FixtureState = {
  pid: number;
  active: boolean;
  activations: number[];
  activationAttempts: { method: string; at: number }[];
};
type Observation = {
  observationId: string;
  elements: { id: string; title?: string }[];
};
type FocusEvent = {
  kind: string;
  targetPid: number;
  previousPid?: number;
  restored?: boolean;
  method?: string;
  reason?: string;
};
type OperatorStatus = {
  focusGuard?: {
    active: boolean;
    targets: { pid: number; causalRemainingMs: number }[];
    events: FocusEvent[];
  };
};
const processEnv = () =>
  Object.fromEntries(
    Object.entries(process.env).filter(
      (entry): entry is [string, string] => entry[1] !== undefined,
    ),
  );
const childExit = (child: ChildProcessWithoutNullStreams) =>
  new Promise<number | null>((resolveExit) =>
    child.once("exit", (code) => resolveExit(code)),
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

const userFront = frontmostApp();
assert.ok(userFront.pid > 0 && userFront.bundleId, JSON.stringify(userFront));
let fixture: BackgroundApp | undefined;
let app: ChildProcessWithoutNullStreams | undefined;
let appStderr = "";
let serverStderr = "";
const client = new Client({ name: "rust-focus-guard", version: "1" });
const transport = new StdioClientTransport({
  command: resolve(root, "dist/mcu-server"),
  env: migrationProbeEnvironment({
    ...processEnv(),
    MACOS_COMPUTER_USE_RUST_CONNECTED_SERVER: "1",
    MACOS_COMPUTER_USE_ENGINE_SOCKET: socketPath,
    MACOS_COMPUTER_USE_ENGINE_SESSION_ID: "focus-session",
    MACOS_COMPUTER_USE_TRACE_FILE: resolve(
      privateDirectory,
      "server-trace.jsonl",
    ),
    MACOS_COMPUTER_USE_LOG_STDERR: "0",
    MACOS_COMPUTER_USE_RUN_ID: "rust-focus-guard-e2e",
    MACOS_COMPUTER_USE_SUITE: "rust-focus-guard",
    MACOS_COMPUTER_USE_TASK_ID: "background-self-activation",
    MACOS_COMPUTER_USE_EPISODE_ID: "single",
  }),
  stderr: "pipe",
});
const status = async (): Promise<OperatorStatus> => {
  const result = await client.callTool(
    { name: "mcu_rust_operator_status", arguments: {} },
    { timeout: 30_000 },
  );
  const text = result.content.find((item) => item.type === "text")?.text ?? "";
  assert.equal(result.isError, false, text);
  return JSON.parse(text) as OperatorStatus;
};
const records: Record<string, unknown>[] = [];
let hostExit: number | null = null;
try {
  fixture = await launchInBackground(fixtureDirectory, [], async () =>
    existsSync(fixtureState) ? (await readState()).pid : undefined,
  );
  app = spawn(appBinary(root), ["--engine-host"], {
    cwd: root,
    env: privateEngineEnvironment(
      root,
      {
        ...processEnv(),
        MACOS_COMPUTER_USE_RUST_APP_PREVIEW: "1",
        MACOS_COMPUTER_USE_ENGINE_SOCKET: socketPath,
        MACOS_COMPUTER_USE_READY_FILE: readyPath,
        MACOS_COMPUTER_USE_STOP_FILE: stopPath,
        MACOS_COMPUTER_USE_TRACE_FILE: appTrace,
        MACOS_COMPUTER_USE_LOG_STDERR: "0",
        MACOS_COMPUTER_USE_RUN_ID: "rust-focus-guard-e2e",
        MACOS_COMPUTER_USE_SUITE: "rust-focus-guard",
        MACOS_COMPUTER_USE_TASK_ID: "background-self-activation",
        MACOS_COMPUTER_USE_EPISODE_ID: "single",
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
    "focus host readiness",
  );
  await client.connect(transport);
  await Bun.sleep(1_200);
  const observed = await client.callTool(
    {
      name: "mcu_rust_observe",
      arguments: { app: bundleId, limit: 80, max_depth: 10 },
    },
    { timeout: 30_000 },
  );
  const observedText =
    observed.content.find((item) => item.type === "text")?.text ?? "";
  assert.equal(observed.isError, false, observedText);
  const observation = rustObservation<Observation>(observed);
  const activate = observation.elements.find(
    (element) => element.title === "Activate Later",
  );
  assert.ok(activate, JSON.stringify(observation.elements));
  const pressed = await client.callTool(
    {
      name: "mcu_rust_press",
      arguments: {
        observation_id: observation.observationId,
        element_id: activate.id,
      },
    },
    { timeout: 30_000 },
  );
  const pressedText =
    pressed.content.find((item) => item.type === "text")?.text ?? "";
  assert.equal(pressed.isError, false, pressedText);
  const activated = await eventually(
    readState,
    (state) => state.activations.length >= 1,
    "fixture self-activated",
  );
  const reverted = await eventually(
    status,
    (value) => (value.focusGuard?.events.length ?? 0) > 0,
    "focus guard emitted activation decision",
  );
  const revertEvent = reverted.focusGuard?.events.at(-1);
  assert.equal(
    revertEvent?.kind,
    "target_self_activated",
    JSON.stringify(revertEvent),
  );
  assert.equal(revertEvent?.restored, true, JSON.stringify(revertEvent));
  assert.equal(revertEvent?.targetPid, fixture.pid);
  assert.equal(revertEvent?.previousPid, userFront.pid);
  await eventually(
    async () => frontmostApp(),
    (front) => front.pid === userFront.pid,
    "focus guard restored previous app",
  );
  records.push({ activated, revertEvent });

  await Bun.sleep(3_400);
  const activationsBefore = (await readState()).activations.length;
  await writeFile(commandPath, "activate 0\n");
  await eventually(
    readState,
    (state) => state.activations.length > activationsBefore,
    "out-of-window activation",
  );
  await eventually(
    async () => frontmostApp(),
    (front) => front.pid === fixture?.pid,
    "out-of-window activation remained frontmost",
  );
  const preserved = await eventually(
    status,
    (value) =>
      value.focusGuard?.events.some(
        (event) =>
          event.kind === "target_activated_by_user" &&
          event.reason === "no_agent_action_in_window",
      ) === true,
    "focus guard preserved out-of-window activation",
  );
  records.push({ preserved: preserved.focusGuard?.events.at(-1) });

  execFileSync("open", ["-b", userFront.bundleId]);
  await eventually(
    async () => frontmostApp(),
    (front) => front.pid === userFront.pid,
    "test restored original frontmost app",
  );

  const causalRead = await client.callTool(
    {
      name: "mcu_rust_observe",
      arguments: { app: bundleId, limit: 80, max_depth: 10 },
    },
    { timeout: 30_000 },
  );
  const causalText =
    causalRead.content.find((item) => item.type === "text")?.text ?? "";
  assert.equal(causalRead.isError, false, causalText);
  const causalObservation = rustObservation<Observation>(causalRead);
  const countButton = causalObservation.elements.find(
    (element) => element.title === "Count",
  );
  assert.ok(countButton, JSON.stringify(causalObservation.elements));
  const counted = await client.callTool(
    {
      name: "mcu_rust_press",
      arguments: {
        observation_id: causalObservation.observationId,
        element_id: countButton.id,
      },
    },
    { timeout: 30_000 },
  );
  assert.equal(
    counted.isError,
    false,
    counted.content.find((item) => item.type === "text")?.text ?? "",
  );
  let restoredEvents =
    (await status()).focusGuard?.events.filter(
      (event) => event.kind === "target_self_activated" && event.restored,
    ).length ?? 0;
  for (let attempt = 0; attempt < 2; attempt++) {
    const before = (await readState()).activations.length;
    await writeFile(commandPath, "activate 0\n");
    await eventually(
      readState,
      (state) => state.activations.length > before,
      `loop activation ${attempt + 1}`,
    );
    await eventually(
      async () => frontmostApp(),
      (front) => front.pid === userFront.pid,
      `loop restore ${attempt + 1}`,
    );
    restoredEvents += 1;
    await eventually(
      status,
      (value) =>
        value.focusGuard?.events.filter(
          (event) => event.kind === "target_self_activated" && event.restored,
        ).length === restoredEvents,
      `loop restore event ${attempt + 1}`,
    );
  }
  const beforeLoop = (await readState()).activations.length;
  await writeFile(commandPath, "activate 0\n");
  await eventually(
    readState,
    (state) => state.activations.length > beforeLoop,
    "loop-limit activation",
  );
  await eventually(
    async () => frontmostApp(),
    (front) => front.pid === fixture?.pid,
    "loop-limit preserves target",
  );
  const loopStatus = await eventually(
    status,
    (value) =>
      value.focusGuard?.events.some(
        (event) => event.kind === "target_activation_loop" && !event.restored,
      ) === true,
    "activation loop event",
  );
  records.push({ loop: loopStatus.focusGuard?.events.at(-1) });
  execFileSync("open", ["-b", userFront.bundleId]);
  await eventually(
    async () => frontmostApp(),
    (front) => front.pid === userFront.pid,
    "test restored original app after loop",
  );
  const ended = await client.callTool(
    { name: "mcu_rust_turn_ended", arguments: {} },
    { timeout: 30_000 },
  );
  const endedText =
    ended.content.find((item) => item.type === "text")?.text ?? "";
  assert.equal(ended.isError, false, endedText);
  const endedStatus = JSON.parse(endedText) as OperatorStatus;
  assert.equal(endedStatus.focusGuard?.active, false);
  assert.deepEqual(endedStatus.focusGuard?.targets, []);

  await client.close();
  const exitPromise = childExit(app);
  await writeFile(stopPath, "stop\n");
  hostExit = await Promise.race([
    exitPromise,
    new Promise<never>((_, rejectExit) =>
      setTimeout(() => rejectExit(new Error("focus host did not exit")), 5_000),
    ),
  ]);
  assert.equal(hostExit, 0);
  assert.equal(existsSync(socketPath), false);
} finally {
  await client.close().catch(() => {});
  if (app && app.exitCode === null) {
    await writeFile(stopPath, "stop\n").catch(() => {});
    await Promise.race([
      childExit(app),
      new Promise((resolveWait) => setTimeout(resolveWait, 1_000)),
    ]);
    if (app.exitCode === null) app.kill("SIGTERM");
  }
  fixture?.kill();
  await Promise.race([
    fixture?.exited ?? Promise.resolve(),
    new Promise((resolveWait) => setTimeout(resolveWait, 5_000)),
  ]);
}

assert.equal(appStderr, "");
assert.equal(serverStderr, "");
await writeFile(
  resolve(artifact, "result.json"),
  `${JSON.stringify(
    {
      outcome: "passed",
      userFront,
      hostExit,
      records,
      socketRemoved: !existsSync(socketPath),
    },
    null,
    2,
  )}\n`,
);
console.log(`rust focus guard passed: ${artifact}`);
