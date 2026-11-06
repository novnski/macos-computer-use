// Foreground lease key-window/Space restoration E2E. A two-window stand-in becomes full-screen with
// its secondary window key; normal and cancelled target leases must return to that exact state.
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
import { prepareSessionInputProbe } from "./session-input-probe.js";
import { signForTests } from "./sign.js";

const root = resolve(import.meta.dir, "..");
const artifact = resolve(root, `artifacts/rust-key-window-lease-${Date.now()}`);
const privateDirectory = resolve(artifact, "private");
const socketPath = resolve(privateDirectory, "engine.sock");
const readyPath = resolve(privateDirectory, "ready");
const stopPath = resolve(privateDirectory, "stop");
const operatorPath = resolve(privateDirectory, "operator-command.json");
const operatorTemp = `${operatorPath}.tmp`;
const policyPath = resolve(privateDirectory, "foreground-policy.json");
const userStatePath = resolve(privateDirectory, "user.json");
const targetStatePath = resolve(privateDirectory, "target.json");
const userDirectory = resolve(artifact, "User Fixture.app");
const targetDirectory = resolve(artifact, "Target Fixture.app");
const userBinary = resolve(userDirectory, "Contents/MacOS/user-fixture");
const targetBinary = resolve(targetDirectory, "Contents/MacOS/target-fixture");
const userBundle = "dev.novnski.macos-computer-use.fixture.user-window";
const targetBundle = "dev.novnski.macos-computer-use.fixture.lease-target";
await mkdir(resolve(userDirectory, "Contents/MacOS"), { recursive: true });
await mkdir(resolve(targetDirectory, "Contents/MacOS"), { recursive: true });
await mkdir(privateDirectory, { recursive: true, mode: 0o700 });
await chmod(privateDirectory, 0o700);
for (const [source, output] of [
  ["e2e/RustUserWindowFixture.swift", userBinary],
  ["e2e/RustKeyFixture.swift", targetBinary],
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
  resolve(userDirectory, "Contents/Info.plist"),
  `<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>${userBundle}</string><key>CFBundleName</key><string>User Fixture</string><key>CFBundleExecutable</key><string>user-fixture</string><key>CFBundlePackageType</key><string>APPL</string></dict></plist>`,
);
await writeFile(
  resolve(targetDirectory, "Contents/Info.plist"),
  `<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>${targetBundle}</string><key>CFBundleName</key><string>Target Fixture</string><key>CFBundleExecutable</key><string>target-fixture</string><key>CFBundlePackageType</key><string>APPL</string></dict></plist>`,
);
signForTests(userDirectory);
signForTests(targetDirectory);

type UserState = {
  pid: number;
  active: boolean;
  keyWindow: string;
  secondaryFullScreen: boolean;
};
type TargetState = {
  pid: number;
  active: boolean;
  events: { kind: string; keyCode: number; active: boolean }[];
};
type Observation = { observationId: string };
type LeaseResult = {
  foregroundLease?: {
    previousPid?: number;
    restored: boolean;
    previousWindowCaptured: boolean;
    keyWindowRestored?: boolean;
  };
};
const processEnv = () =>
  Object.fromEntries(
    Object.entries(process.env).filter(
      (entry): entry is [string, string] => entry[1] !== undefined,
    ),
  );
const readUser = async (): Promise<UserState> =>
  JSON.parse(await readFile(userStatePath, "utf8"));
const readTarget = async (): Promise<TargetState> =>
  JSON.parse(await readFile(targetStatePath, "utf8"));
async function eventually<T>(
  read: () => Promise<T>,
  test: (value: T) => boolean,
  label: string,
  timeoutMs = 10_000,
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

const originalFront = frontmostApp();
let userFixture: BackgroundApp | undefined;
let targetFixture: BackgroundApp | undefined;
let app: ChildProcessWithoutNullStreams | undefined;
let finishSessionInputProbe: (() => Promise<void>) | undefined;
let appStderr = "";
let serverStderr = "";
const client = new Client({ name: "rust-key-window-lease", version: "1" });
const transport = new StdioClientTransport({
  command: resolve(root, "dist/mcu-server"),
  env: migrationProbeEnvironment({
    ...processEnv(),
    MACOS_COMPUTER_USE_RUST_CONNECTED_SERVER: "1",
    MACOS_COMPUTER_USE_ENGINE_SOCKET: socketPath,
    MACOS_COMPUTER_USE_ENGINE_SESSION_ID: "key-window-lease",
    MACOS_COMPUTER_USE_LOG_STDERR: "0",
  }),
  stderr: "pipe",
});
const records: Record<string, unknown>[] = [];
let hostExit: number | null = null;
try {
  userFixture = await launchInBackground(
    userDirectory,
    [userStatePath],
    async () =>
      existsSync(userStatePath) ? (await readUser()).pid : undefined,
  );
  targetFixture = await launchInBackground(
    targetDirectory,
    [targetStatePath],
    async () =>
      existsSync(targetStatePath) ? (await readTarget()).pid : undefined,
  );
  await writeFile(`${userStatePath}.cmd`, "activate-secondary\n");
  await Bun.sleep(100);
  execFileSync("open", ["-b", userBundle]);
  await eventually(
    readUser,
    (state) => state.active && state.keyWindow === "User Secondary",
    "secondary user window active",
  );
  await writeFile(`${userStatePath}.cmd`, "fullscreen-secondary\n");
  const fullScreenUser = await eventually(
    readUser,
    (state) =>
      state.active &&
      state.keyWindow === "User Secondary" &&
      state.secondaryFullScreen,
    "secondary user window full-screen",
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
    "key-window host readiness",
  );
  await client.connect(transport);
  await writeFile(
    operatorTemp,
    `${JSON.stringify({
      action: "set_foreground_policy",
      mode: "always",
      idle_seconds: 30,
    })}\n`,
  );
  await rename(operatorTemp, operatorPath);
  await eventually(
    async () => existsSync(operatorPath),
    (exists) => !exists,
    "always policy applied",
  );

  const observe = async (): Promise<Observation> => {
    const result = await client.callTool(
      {
        name: "mcu_rust_observe",
        arguments: { app: targetBundle, limit: 40, max_depth: 8 },
      },
      { timeout: 30_000 },
    );
    const text =
      result.content.find((item) => item.type === "text")?.text ?? "";
    assert.equal(result.isError, false, text);
    return rustObservation<Observation>(result);
  };
  const lease = (observation: Observation, signal?: AbortSignal) =>
    client.callTool(
      {
        name: "mcu_rust_press_key",
        arguments: {
          observation_id: observation.observationId,
          key: "escape",
          duration_ms: signal ? 5_000 : 0,
          foreground: "lease",
        },
      },
      { timeout: 30_000, signal },
    );

  assert.ok(app.pid);
  const sessionProbe = await prepareSessionInputProbe({
    root,
    artifact,
    label: "key",
    workerPid: app.pid,
    targetFixturePid: targetFixture.pid,
    previousFixturePid: userFixture.pid,
  });
  finishSessionInputProbe = sessionProbe.finish;
  const normalObservation = await observe();
  const normal = await sessionProbe.run(() => lease(normalObservation));
  const normalText =
    normal.content.find((item) => item.type === "text")?.text ?? "";
  assert.equal(normal.isError, false, normalText);
  const normalResult = JSON.parse(normalText) as LeaseResult;
  // Preserve the exact restoration gate even if a following assertion fails.
  await writeFile(
    resolve(artifact, "initial-key-lease-evidence.json"),
    `${JSON.stringify(
      {
        baseline: {
          pid: fullScreenUser.pid,
          active: fullScreenUser.active,
          secondaryWindowWasKey: fullScreenUser.keyWindow === "User Secondary",
          secondaryFullScreen: fullScreenUser.secondaryFullScreen,
        },
        foregroundLease: normalResult.foregroundLease ?? null,
      },
      null,
      2,
    )}\n`,
  );
  assert.equal(normalResult.foregroundLease?.previousPid, userFixture.pid);
  assert.equal(normalResult.foregroundLease?.restored, true);
  assert.equal(normalResult.foregroundLease?.previousWindowCaptured, true);
  assert.equal(
    normalResult.foregroundLease?.keyWindowRestored,
    true,
    JSON.stringify(normalResult.foregroundLease),
  );
  const normalRestored = await eventually(
    readUser,
    (state) =>
      state.active &&
      state.keyWindow === "User Secondary" &&
      state.secondaryFullScreen,
    "normal lease restored full-screen key window",
  );
  records.push({ fullScreenUser, normalResult, normalRestored });

  const cancelledObservation = await observe();
  const keyDownBefore = (await readTarget()).events.filter(
    (event) => event.kind === "key_down" && event.keyCode === 53,
  ).length;
  const controller = new AbortController();
  const pending = lease(cancelledObservation, controller.signal).then(
    () => "unexpected success",
    (error: unknown) => String(error),
  );
  await eventually(
    readTarget,
    (state) =>
      state.events.filter(
        (event) => event.kind === "key_down" && event.keyCode === 53,
      ).length > keyDownBefore,
    "cancelled full-screen lease reached target",
  );
  controller.abort();
  const cancellationError = await pending;
  assert.match(cancellationError, /abort|cancel/i);
  const cancelledRestored = await eventually(
    readUser,
    (state) =>
      state.active &&
      state.keyWindow === "User Secondary" &&
      state.secondaryFullScreen,
    "cancelled lease restored full-screen key window",
  );
  records.push({ cancellationError, cancelledRestored });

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
        () => rejectExit(new Error("key-window host did not exit")),
        5_000,
      ),
    ),
  ]);
  assert.equal(hostExit, 0);
  assert.equal(existsSync(socketPath), false);
} finally {
  await finishSessionInputProbe?.();
  await client.close().catch(() => {});
  if (app && app.exitCode === null) app.kill("SIGTERM");
  userFixture?.kill();
  targetFixture?.kill();
  await Promise.race([
    Promise.all([userFixture?.exited, targetFixture?.exited]),
    new Promise((resolveWait) => setTimeout(resolveWait, 5_000)),
  ]);
  if (originalFront.bundleId) {
    execFileSync("open", ["-b", originalFront.bundleId]);
  }
}

assert.equal(appStderr, "");
assert.equal(serverStderr, "");
await writeFile(
  resolve(artifact, "result.json"),
  `${JSON.stringify(
    {
      outcome: "passed",
      originalFront,
      records,
      hostExit,
      socketRemoved: !existsSync(socketPath),
    },
    null,
    2,
  )}\n`,
);
console.log(`rust key-window lease passed: ${artifact}`);
