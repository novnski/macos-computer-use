// VM-only production MCP E2E: a fixture-owned AXDockItem proves the policy gate.
import assert from "node:assert/strict";
import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import {
  productExecutable,
  productLaunch,
  productRuntime,
} from "../scripts/product-entrypoints.js";
import {
  type BackgroundApp,
  frontmostApp,
  launchInBackground,
} from "./focus-guard.js";
import { privateEngineEnvironment } from "./rust-environment.js";
import { signForTests } from "./sign.js";
import { socketDir, socketPath } from "./socket-dir.js";
import { stageTestWorker } from "./test-worker.js";

assert.equal(process.env.MACOS_COMPUTER_USE_E2E_VM, "1", "VM-only test");
assert.equal(productRuntime(), "rust");
assert.equal(
  execFileSync("/usr/sbin/sysctl", ["-n", "kern.hv_vmm_present"], {
    encoding: "utf8",
  }).trim(),
  "1",
);
const root = resolve(import.meta.dir, "..");
const artifact = resolve(root, `artifacts/dock-role-policy-${Date.now()}`);
await mkdir(artifact, { recursive: true });
const privateDirectory = socketDir();
const controlSocket = socketPath("dock-role.sock");
const engineSocket = `${controlSocket}.engine`;
const policyPath = resolve(privateDirectory, "dock-role-policy.json");
const operatorPath = resolve(privateDirectory, "dock-role-operator.json");
const operatorTemp = `${operatorPath}.tmp`;
const readyPath = resolve(privateDirectory, "dock-role-ready");
const stopPath = resolve(privateDirectory, "dock-role-stop");
const fixtureDirectory = resolve(artifact, "Dock Role Fixture.app");
const fixtureBinary = resolve(
  fixtureDirectory,
  "Contents/MacOS/dock-role-fixture",
);
const statePath = resolve(artifact, "fixture.json");
const bundleId = "dev.novnski.macos-computer-use.fixture.dock-role";

type FixtureState = { pid: number; active: boolean; pressCount: number };
type Point = { x: number; y: number };
type Policy = { mode?: string; allowedNow?: boolean; persistent?: boolean };
type Wire = {
  ok: boolean;
  data?: Record<string, unknown>;
  error?: { code?: string; message?: string };
};
type Exit = {
  code: number | null;
  signal: NodeJS.Signals | null;
  error?: string;
};
const evidence: Record<string, unknown> = { outcome: "failed", cases: [] };
const cases = evidence.cases as Record<string, unknown>[];
let fixture: BackgroundApp | undefined;
let host: ChildProcess | undefined;
let hostExit: Promise<Exit> | undefined;
let owner: Client | undefined;
let foreign: Client | undefined;
let activePolicy = "never";
let policyCreated = false;
let hostStopped = true;
let failure: unknown;
let hostStderr = "";

async function eventually<T>(
  read: () => Promise<T>,
  ready: (value: T) => boolean,
  label: string,
): Promise<T> {
  const deadline = Date.now() + 10_000;
  let value = await read();
  while (!ready(value) && Date.now() < deadline) {
    await Bun.sleep(40);
    value = await read();
  }
  if (!ready(value)) throw new Error(`${label}: ${JSON.stringify(value)}`);
  return value;
}
const fixtureState = async (): Promise<FixtureState> =>
  JSON.parse(await readFile(statePath, "utf8"));
async function call(
  client: Client,
  name: string,
  args: Record<string, unknown> = {},
): Promise<Wire> {
  const result = await client.callTool(
    { name, arguments: args },
    { timeout: 30_000 },
  );
  const output = result.structuredContent as Wire | undefined;
  assert.ok(output, `${name} omitted structured result`);
  return output;
}
async function policy(client: Client): Promise<Policy> {
  const result = await call(client, "macos_feedback");
  assert.equal(result.ok, true, JSON.stringify(result));
  return result.data?.foregroundPolicy as Policy;
}
async function setPolicy(
  client: Client,
  mode: "never" | "always",
): Promise<Policy> {
  // Assume the command may have taken effect even if its reply or readback is lost.
  activePolicy = mode;
  await writeFile(
    operatorTemp,
    `${JSON.stringify({ action: "set_foreground_policy", mode, idle_seconds: 30 })}\n`,
    { mode: 0o600 },
  );
  await rename(operatorTemp, operatorPath);
  await eventually(
    async () => existsSync(operatorPath),
    (exists) => !exists,
    "policy command processed",
  );
  const current = await eventually(
    () => policy(client),
    (value) => value.mode === mode,
    "policy readback",
  );
  assert.equal(current.persistent, true);
  assert.equal(current.allowedNow, mode === "always");
  activePolicy = mode;
  return current;
}

try {
  const workerApp = await stageTestWorker(root);
  await mkdir(resolve(fixtureDirectory, "Contents/MacOS"), { recursive: true });
  await writeFile(
    resolve(fixtureDirectory, "Contents/Info.plist"),
    `<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>${bundleId}</string><key>CFBundleName</key><string>Dock Role Fixture</string><key>CFBundleExecutable</key><string>dock-role-fixture</string><key>CFBundlePackageType</key><string>APPL</string></dict></plist>`,
  );
  execFileSync(
    "xcrun",
    [
      "swiftc",
      "-swift-version",
      "5",
      "-framework",
      "AppKit",
      "e2e/DockRoleFixture.swift",
      "-o",
      fixtureBinary,
    ],
    { cwd: root, stdio: "pipe" },
  );
  signForTests(fixtureDirectory);
  const initialFront = frontmostApp();
  fixture = await launchInBackground(
    fixtureDirectory,
    [statePath],
    async () => {
      const state = await fixtureState().catch(() => undefined);
      return state?.pid;
    },
  );
  const initialState = await eventually(
    fixtureState,
    (state) => state.pid > 0,
    "fixture ready",
  );
  assert.equal(initialState.active, false);
  assert.notEqual(initialFront.pid, fixture.pid);
  await writeFile(policyPath, '{"mode":"never","idleSeconds":30}\n', {
    mode: 0o600,
    flag: "wx",
  });
  policyCreated = true;
  const environment = privateEngineEnvironment(
    root,
    {
      ...process.env,
      MACOS_COMPUTER_USE_APP_PATH: workerApp,
      MACOS_COMPUTER_USE_SOCKET_PATH: controlSocket,
      MACOS_COMPUTER_USE_ENGINE_SOCKET: engineSocket,
      MACOS_COMPUTER_USE_FOREGROUND_POLICY_FILE: policyPath,
      MACOS_COMPUTER_USE_OPERATOR_CONTROL_FILE: operatorPath,
      MACOS_COMPUTER_USE_READY_FILE: readyPath,
      MACOS_COMPUTER_USE_STOP_FILE: stopPath,
      MACOS_COMPUTER_USE_ACTIVITY_DIR: resolve(
        privateDirectory,
        "dock-role-activity",
      ),
    },
    "engine-host",
  );
  host = spawn(
    productExecutable(root, "macos-computer-use-worker", environment),
    ["--engine-host"],
    { cwd: root, env: environment, stdio: ["ignore", "ignore", "pipe"] },
  );
  hostStopped = false;
  host.stderr?.on("data", (chunk) => {
    hostStderr += String(chunk);
  });
  hostExit = new Promise<Exit>((done) => {
    host?.once("exit", (code, signal) => done({ code, signal }));
    host?.once("error", (error) =>
      done({ code: null, signal: null, error: String(error) }),
    );
  });
  await eventually(
    async () => existsSync(readyPath) && existsSync(engineSocket),
    Boolean,
    "private engine ready",
  );
  async function connect(session: string): Promise<Client> {
    const client = new Client({ name: session, version: "1" });
    await client.connect(
      new StdioClientTransport({
        ...productLaunch(root, "mcp", {
          ...environment,
          MACOS_COMPUTER_USE_ENGINE_SESSION_ID: session,
        }),
        stderr: "pipe",
      }),
    );
    return client;
  }
  owner = await connect("dock-role-owner");
  foreign = await connect("dock-role-foreign");
  const never = await policy(owner);
  assert.equal(never.mode, "never");
  assert.equal(never.allowedNow, false);
  assert.equal(never.persistent, true);
  const observed = await call(owner, "macos_observe", {
    app: String(fixture.pid),
    format: "json",
  });
  assert.equal(observed.ok, true, JSON.stringify(observed));
  const observationId = observed.data?.observationId;
  assert.equal(typeof observationId, "string");
  const elements = observed.data?.elements as {
    elementId: string;
    identifier?: string;
    role?: string;
    actions?: string[];
  }[];
  const target = elements.find(
    (row) => row.identifier === "mcu.fixture.owned-dock-role",
  );
  assert.ok(target, "fixture did not expose its owned Dock-role target");
  assert.equal(target.role, "AXDockItem", JSON.stringify(target));
  assert.ok(target.actions?.includes("AXPress"), JSON.stringify(target));
  const args = { observationId, elementId: target.elementId };
  const before = await fixtureState();
  const permissionsBefore = await call(owner, "macos_permissions");
  const pointerBefore = permissionsBefore.data?.hardwarePointer as
    | Point
    | undefined;
  assert.ok(
    pointerBefore &&
      Number.isFinite(pointerBefore.x) &&
      Number.isFinite(pointerBefore.y),
  );
  Object.assign(evidence, {
    never,
    observedTarget: target,
    before,
    initialFront,
    pointerBefore,
  });
  cases.push({ name: "foreign refusal", attempted: true });
  const foreignResult = await call(foreign, "macos_click", args);
  cases.push({ name: "foreign result", result: foreignResult });
  assert.equal(foreignResult.ok, false);
  assert.equal(
    foreignResult.error?.code,
    "stale_observation",
    JSON.stringify(foreignResult),
  );
  cases.push({ name: "Never refusal", attempted: true });
  const denied = await call(owner, "macos_click", args);
  cases.push({ name: "Never result", result: denied });
  assert.equal(denied.ok, false);
  assert.equal(
    denied.error?.code,
    "foreground_blocked_by_policy",
    JSON.stringify(denied),
  );
  await Bun.sleep(250);
  const afterDenied = await fixtureState();
  const frontAfterDenied = frontmostApp();
  const pointerAfter = (await call(owner, "macos_permissions")).data
    ?.hardwarePointer as Point | undefined;
  Object.assign(evidence, { afterDenied, frontAfterDenied, pointerAfter });
  assert.equal(afterDenied.pressCount, before.pressCount);
  assert.equal(afterDenied.active, before.active);
  assert.equal(frontAfterDenied.pid, initialFront.pid);
  assert.ok(
    pointerAfter &&
      Math.hypot(
        pointerAfter.x - pointerBefore.x,
        pointerAfter.y - pointerBefore.y,
      ) <= 1.5,
  );
  const always = await setPolicy(owner, "always");
  cases.push({ name: "Always readback", policy: always });
  cases.push({ name: "owned positive press", attempted: true });
  const allowed = await call(owner, "macos_click", args);
  cases.push({ name: "owned positive result", result: allowed });
  assert.equal(allowed.ok, true, JSON.stringify(allowed));
  const pressed = await eventually(
    fixtureState,
    (state) => state.pressCount === before.pressCount + 1,
    "one fixture press",
  );
  cases.push({ name: "independent fixture effect", pressed });
  assert.equal(pressed.active, false);
  assert.equal(frontmostApp().pid, initialFront.pid);
  cases.push({ name: "consumed authority refusal", attempted: true });
  const consumed = await call(owner, "macos_click", args);
  cases.push({ name: "consumed result", result: consumed });
  assert.equal(consumed.ok, false);
  assert.equal(
    consumed.error?.code,
    "stale_observation",
    JSON.stringify(consumed),
  );
  await Bun.sleep(250);
  assert.equal((await fixtureState()).pressCount, before.pressCount + 1);
  evidence.finalPolicy = await setPolicy(owner, "never");
} catch (error) {
  failure = error;
} finally {
  if (owner && activePolicy !== "never") {
    try {
      evidence.finalPolicy = await setPolicy(owner, "never");
    } catch (error) {
      failure ??= error;
    }
  }
  for (const client of [foreign, owner]) {
    if (!client) continue;
    await client
      .callTool({ name: "turn_ended", arguments: {} })
      .catch(() => {});
    await client.close().catch((error) => {
      failure ??= error;
    });
  }
  if (host && hostExit) {
    if (host.exitCode === null && host.signalCode === null) {
      await writeFile(stopPath, "stop\n").catch((error) => {
        failure ??= error;
      });
    }
    let exited = await Promise.race([
      hostExit,
      Bun.sleep(5_000).then(() => undefined),
    ]);
    if (!exited) {
      host.kill("SIGTERM");
      exited = await Promise.race([
        hostExit,
        Bun.sleep(2_000).then(() => undefined),
      ]);
      failure ??= new Error("Private engine did not stop cleanly");
    }
    evidence.engineExit = exited ?? null;
    hostStopped = Boolean(exited);
    if (
      !exited ||
      exited.code !== 0 ||
      exited.signal ||
      exited.error ||
      existsSync(engineSocket)
    )
      failure ??= new Error("Private engine cleanup unconfirmed");
  }
  if (fixture) {
    fixture.kill();
    const fixtureStopped = await Promise.race([
      fixture.exited.then(() => true),
      Bun.sleep(5_000).then(() => false),
    ]);
    evidence.fixtureStopped = fixtureStopped;
    if (!fixtureStopped)
      failure ??= new Error("Owned fixture cleanup unconfirmed");
  }
  if (hostStopped && policyCreated)
    await rm(policyPath, { force: true }).catch((error) => {
      failure ??= error;
    });
  evidence.policyFileRemoved = !policyCreated || !existsSync(policyPath);
  if (!evidence.policyFileRemoved)
    failure ??= new Error("Private policy cleanup unconfirmed");
  evidence.hostStderr = hostStderr.slice(-4_000);
  evidence.outcome = failure ? "failed" : "passed";
  if (failure)
    evidence.error =
      failure instanceof Error
        ? (failure.stack ?? failure.message)
        : String(failure);
  await writeFile(
    resolve(artifact, "result.json"),
    `${JSON.stringify(evidence, null, 2)}\n`,
  );
}
if (failure) throw failure;
console.log(`dock role policy passed: ${artifact}`);
