// Runs in a verified lab VM only. Real AppKit menus, real connected Rust engine, repeatable JSON.
import assert from "node:assert/strict";
import {
  type ChildProcessWithoutNullStreams,
  execFileSync,
  spawn,
} from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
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
  cleanupMenuSuite,
  type MenuCleanupError,
  prepareMenuFixture,
  verifyMenuFailureArtifacts,
} from "./rust-menu-artifacts.js";
import {
  eventually,
  type MenuProbeState,
  runMenuProbes,
  verifyMenuCancellationTrace,
} from "./rust-menu-probes.js";
import { rustObservation } from "./rust-observation-result.js";

if (
  process.env.MACOS_COMPUTER_USE_E2E_VM !== "1" ||
  execFileSync("/usr/sbin/sysctl", ["-n", "kern.hv_vmm_present"], {
    encoding: "utf8",
  }).trim() !== "1"
)
  throw new Error(
    "rust-menus runs only in a verified VM via scripts/vm-e2e.ts",
  );

const root = resolve(import.meta.dir, "..");
const args = process.argv.slice(2);
const option = (name: string) => {
  const index = args.indexOf(`--${name}`);
  return index < 0 ? undefined : args[index + 1];
};
const failureProbe = option("failure-artifact-probe");
const artifact = resolve(
  option("out") ?? resolve(root, `artifacts/rust-menus-${Date.now()}`),
);
const privateDirectory = resolve(artifact, "private");
const socketPath = resolve(privateDirectory, "engine.sock");
const readyPath = resolve(privateDirectory, "ready");
const stopPath = resolve(privateDirectory, "stop");
const operatorPath = resolve(privateDirectory, "operator-command.json");
const fixtureState = resolve(privateDirectory, "fixture.json");
const tracePath = resolve(privateDirectory, "engine-trace.jsonl");
const fixtureDirectory = resolve(artifact, "AX Actions Fixture.app");
const fixtureBinary = resolve(
  fixtureDirectory,
  "Contents/MacOS/ax-actions-fixture",
);
const injector = resolve(artifact, "external-input");
const bundleId = "dev.novnski.macos-computer-use.fixture.rust-menus";

type FixtureState = MenuProbeState & {
  pid: number;
  active: boolean;
  tracking: boolean;
};
type MenuRow = {
  path: string[];
  title: string;
  enabled: boolean;
  shortcut?: string;
  checked: boolean;
  hasSubmenu: boolean;
};
type Listing = { background: boolean; truncated: boolean; items: MenuRow[] };
type Action = {
  dispatched: boolean;
  action: string;
  requiresObservation: boolean;
  keyRoute?: {
    route: string;
    menuPath: string[];
    targetWasBackground: boolean;
  };
};
type Intervention = {
  quietRemainingMs: number;
  lastSource: string;
  requiresRequery: boolean;
};
const processEnv = Object.fromEntries(
  Object.entries(process.env).filter(
    (entry): entry is [string, string] => entry[1] !== undefined,
  ),
);
const readState = async (): Promise<FixtureState> =>
  JSON.parse(await readFile(fixtureState, "utf8"));
const resultText = (result: { content: { type: string; text?: string }[] }) =>
  result.content.find((item) => item.type === "text")?.text ?? "";

let userFront = { pid: 0, bundleId: "" };
const client = new Client({ name: "rust-menus-e2e", version: "1" });
const records: Record<string, unknown>[] = [];
let fixture: BackgroundApp | undefined;
let app: ChildProcessWithoutNullStreams | undefined;
let stderr = "";
let failure: unknown;
let failurePhase: string | undefined;
let phase = "setup";
let cleanupErrors: MenuCleanupError[] = [];
let hostExit: number | null = null;
const transport = new StdioClientTransport({
  command: resolve(root, "dist/mcu-server"),
  env: {
    ...processEnv,
    MACOS_COMPUTER_USE_RUST_CONNECTED_SERVER: "1",
    MACOS_COMPUTER_USE_ENGINE_SOCKET: socketPath,
    MACOS_COMPUTER_USE_ENGINE_SESSION_ID: "rust-menus-e2e",
    MACOS_COMPUTER_USE_LOG_STDERR: "0",
  },
  stderr: "pipe",
});
const call = (args: Record<string, unknown>) =>
  client.callTool(
    { name: "mcu_rust_menu", arguments: { app: bundleId, ...args } },
    { timeout: 30_000 },
  );
const ok = async <T>(args: Record<string, unknown>): Promise<T> => {
  const result = await call(args);
  const text = resultText(result);
  assert.equal(result.isError, false, text);
  const value = JSON.parse(text) as T;
  records.push({ args, value });
  return value;
};
const refuse = async (args: Record<string, unknown>, error: RegExp) => {
  const before = (await readState()).invocations.length;
  const result = await call(args);
  const text = resultText(result);
  assert.equal(result.isError, true, text);
  assert.match(text, error);
  assert.equal(
    (await readState()).invocations.length,
    before,
    "refusal dispatches nothing",
  );
  records.push({ args, error: text });
};
const command = async (value: Record<string, unknown>) => {
  await writeFile(`${operatorPath}.tmp`, `${JSON.stringify(value)}\n`);
  await rename(`${operatorPath}.tmp`, operatorPath);
  await eventually(
    async () => existsSync(operatorPath),
    (exists) => !exists,
    "operator command applied",
  );
};
const invoke = async (path: string[], invocation: string) => {
  const before = (await readState()).invocations.length;
  const result = await ok<Action>({ action: "invoke", path });
  assert.equal(result.dispatched, true);
  assert.equal(result.action, "AXMenuItemPress");
  assert.equal(result.keyRoute?.route, "menu");
  assert.equal(result.keyRoute?.targetWasBackground, true);
  assert.deepEqual(result.keyRoute?.menuPath, path);
  const state = await eventually(
    readState,
    (state) => state.invocations.length > before,
    "menu command reached fixture",
  );
  assert.deepEqual(
    state.invocations.slice(before).map((entry) => entry.name),
    [invocation],
    "one dispatch only",
  );
  assert.equal(
    state.invocations[before]?.active,
    false,
    "AX command ran in background",
  );
  records.push({ path, fixture: state });
  return state;
};
async function exerciseMenus() {
  records.push({
    failureArtifactProbes: await verifyMenuFailureArtifacts(root, artifact),
  });
  userFront = frontmostApp();
  await prepareMenuFixture({
    root,
    artifact,
    fixtureDirectory,
    fixtureBinary,
    injector,
    bundleId,
    phase: (value) => {
      phase = value;
    },
  });
  fixture = await launchInBackground(
    fixtureDirectory,
    [fixtureState, "--rust-menu-probes"],
    async () =>
      existsSync(fixtureState) ? (await readState()).pid : undefined,
  );
  app = spawn(resolve(root, "dist/mcu-app"), ["--engine-host"], {
    cwd: root,
    env: {
      ...processEnv,
      MACOS_COMPUTER_USE_RUST_APP_PREVIEW: "1",
      MACOS_COMPUTER_USE_ENGINE_SOCKET: socketPath,
      MACOS_COMPUTER_USE_READY_FILE: readyPath,
      MACOS_COMPUTER_USE_STOP_FILE: stopPath,
      MACOS_COMPUTER_USE_OPERATOR_CONTROL_FILE: operatorPath,
      MACOS_COMPUTER_USE_TRACE_FILE: tracePath,
      MACOS_COMPUTER_USE_LOG_STDERR: "0",
    },
    stdio: ["pipe", "pipe", "pipe"],
  });
  let hostSpawnError: Error | undefined;
  app.once("error", (error) => {
    hostSpawnError = error;
  });
  app.stderr.on("data", (chunk) => {
    stderr += String(chunk);
  });
  transport.stderr?.on("data", (chunk) => {
    stderr += String(chunk);
  });
  await eventually(
    async () => {
      if (hostSpawnError) throw hostSpawnError;
      if (app?.exitCode !== null || app?.signalCode !== null)
        throw new Error("menu engine host exited during setup");
      return existsSync(readyPath) && existsSync(socketPath);
    },
    Boolean,
    "Rust engine host ready",
  );
  await client.connect(transport);
  phase = "native-menu-e2e";
  assert.ok(userFront.pid > 0 && userFront.bundleId.length > 0);
  execFileSync("open", ["-b", userFront.bundleId]);
  await eventually(
    async () => frontmostApp(),
    (front) => front.pid === userFront.pid,
    "VM user foreground restored",
  );

  const listing = await ok<Listing>({ action: "list" });
  await writeFile(
    resolve(artifact, "menu-list.json"),
    `${JSON.stringify(listing, null, 2)}\n`,
  );
  assert.equal(listing.background, true);
  assert.equal(listing.truncated, false);
  assert.ok(
    !listing.items.some(
      (item) =>
        item.path[0] === "Apple" || item.path.includes("Services localisés"),
    ),
  );
  const row = (...path: string[]) => {
    const item = listing.items.find(
      (item) => item.path.join(" > ") === path.join(" > "),
    );
    assert.ok(item, `missing menu ${path.join(" > ")}`);
    return item;
  };
  assert.equal(row("Actions", "Delegate Command").shortcut, "cmd+j");
  assert.equal(row("Actions", "Context Command").shortcut, "shift+cmd+y");
  assert.equal(row("Actions", "Upper Key Command").shortcut, "shift+cmd+k");
  assert.equal(row("Actions", "Disabled Command").enabled, false);
  assert.equal(row("Actions", "Arrow Command").shortcut, "ctrl+cmd+right");
  assert.equal(row("Actions", "Checked Command").checked, true);
  assert.equal(row("Actions", "More").hasSubmenu, true);
  assert.equal(row("Actions", "More", "Nested Command").shortcut, "alt+cmd+n");
  assert.equal(row("Guard Probes", "Disabled Submenu").enabled, false);
  assert.equal(
    row("Guard Probes", "Disabled Submenu", "Enabled Child").enabled,
    true,
  );
  const filtered = await ok<Listing>({ action: "list", menu: "Actions" });
  assert.ok(filtered.items.every((item) => item.path[0] === "Actions"));
  const limited = await ok<Listing>({ action: "list", limit: 1 });
  assert.equal(limited.items.length, 1);
  assert.equal(limited.truncated, true);
  const shallow = await ok<Listing>({ action: "list", depth: 1 });
  assert.ok(shallow.items.every((item) => item.path.length === 1));
  assert.equal(shallow.truncated, true);
  assertUserFocusKept(userFront, "Rust menu listing");

  for (const args of [
    { action: "list", limit: 0 },
    { action: "list", depth: 7 },
    { action: "list", path: ["Actions"] },
    { action: "invoke" },
    { action: "invoke", path: ["Actions"], depth: 1 },
  ])
    await refuse(args, /invalid_input/);
  await refuse(
    { action: "invoke", path: ["Actions", "Missing Command"] },
    /menu_item_not_found/,
  );
  await refuse(
    { action: "invoke", path: ["Actions", "delegate command"] },
    /menu_item_not_found/,
  );
  await refuse(
    { action: "invoke", path: ["Actions", "Chord Command"] },
    /menu_item_not_found/,
  );
  await refuse(
    { action: "invoke", path: ["Actions", "Disabled Command"] },
    /menu_item_disabled/,
  );
  await refuse(
    {
      action: "invoke",
      path: ["Guard Probes", "Disabled Submenu", "Enabled Child"],
    },
    /menu_item_disabled/,
  );
  await refuse(
    { action: "invoke", path: ["Actions", "More"] },
    /menu_item_not_command/,
  );
  await refuse(
    { action: "invoke", path: ["Actions", "Duplicate Command"] },
    /ambiguous_menu_item/,
  );
  await refuse(
    { action: "invoke", path: ["Apple", "About This Mac"] },
    /menu_item_protected/,
  );
  const appMenu = listing.items.find(
    (item) => item.path.length === 1 && item.path[0] !== "Actions",
  );
  assert.ok(appMenu, "fixture app menu present");
  await refuse(
    {
      action: "invoke",
      path: [appMenu.title, "Services localisés", "Protected Command"],
    },
    /menu_item_protected/,
  );
  await invoke(["Actions", "Delegate Command"], "delegate");

  await runMenuProbes({
    client,
    bundleId,
    fixtureState,
    tracePath,
    engineSocket: socketPath,
    readState,
    call,
    resultText,
    refuse,
    invoke,
    records,
  });
  await invoke(["Actions", "More", "Nested Command"], "nested");
  await invoke(["Actions", "Chord Command [⌘K ⌘J]"], "chord");
  assertUserFocusKept(userFront, "Rust background menu invocation");

  await command({ action: "pause" });
  await refuse({ action: "list" }, /operator_paused/);
  await refuse(
    { action: "invoke", path: ["Actions", "Delegate Command"] },
    /operator_paused/,
  );
  await command({ action: "resume" });
  await ok<Listing>({ action: "list" });

  await invoke(["Actions", "Activating Command"], "activating");
  await eventually(
    async () => {
      const status = await client.callTool(
        { name: "mcu_rust_operator_status", arguments: {} },
        { timeout: 30_000 },
      );
      assert.equal(status.isError, false, resultText(status));
      return JSON.parse(resultText(status)) as {
        focusGuard?: {
          events?: { kind: string; targetPid: number; restored?: boolean }[];
        };
      };
    },
    (status) =>
      status.focusGuard?.events?.some(
        (event) =>
          event.kind === "target_self_activated" &&
          event.targetPid === fixture?.pid &&
          event.restored,
      ) === true,
    "focus guard restored activating command",
  );
  await eventually(
    async () => frontmostApp(),
    (front) => front.pid === userFront.pid,
    "user app remains foreground",
  );

  execFileSync(injector, [String(fixture.pid)]);
  const observeIntervention = async () => {
    const result = await client.callTool(
      {
        name: "mcu_rust_observe",
        arguments: { app: bundleId, limit: 30, max_depth: 5 },
      },
      { timeout: 30_000 },
    );
    assert.equal(result.isError, false, resultText(result));
    return rustObservation<{ intervention: Intervention }>(result).intervention;
  };
  await eventually(
    observeIntervention,
    (status) =>
      status.lastSource === "external_process" && status.quietRemainingMs > 0,
    "external input observed",
  );
  await refuse(
    { action: "invoke", path: ["Actions", "Delegate Command"] },
    /user_interaction_active/,
  );
  await eventually(
    observeIntervention,
    (status) => status.quietRemainingMs === 0,
    "intervention quiet period ended",
  );
  await invoke(["Actions", "Delegate Command"], "delegate");

  await command({
    action: "stop_target",
    key: bundleId,
    name: "AX Actions Fixture",
  });
  await refuse({ action: "list" }, /app_stopped_by_user/);
  await refuse(
    { action: "invoke", path: ["Actions", "Delegate Command"] },
    /app_stopped_by_user/,
  );

  const protectedClient = new Client({
    name: "rust-menus-protected-e2e",
    version: "1",
  });
  try {
    await protectedClient.connect(
      new StdioClientTransport({
        command: resolve(root, "dist/mcu-server"),
        env: {
          ...processEnv,
          MACOS_COMPUTER_USE_MIGRATION_PROBE: "1",
          MACOS_COMPUTER_USE_EXTRA_PROTECTED_BUNDLE_IDS: bundleId,
          MACOS_COMPUTER_USE_LOG_STDERR: "0",
        },
        stderr: "pipe",
      }),
    );
    for (const args of [
      { action: "list" },
      { action: "invoke", path: ["Actions", "Delegate Command"] },
    ]) {
      const before = (await readState()).invocations.length;
      const result = await protectedClient.callTool(
        { name: "mcu_rust_menu", arguments: { app: bundleId, ...args } },
        { timeout: 30_000 },
      );
      assert.equal(result.isError, true, resultText(result));
      assert.match(resultText(result), /protected_target/);
      assert.equal((await readState()).invocations.length, before);
      records.push({ protected: args, error: resultText(result) });
    }
  } finally {
    await protectedClient.close();
  }
  assert.equal(
    (await readState()).tracking,
    false,
    "no menu opened for tracking",
  );
  assert.ok(
    !(await readState()).menuEvents.some(
      (event) => event.event === "beginTracking" || event.event === "willOpen",
    ),
    "no menu ever opened for tracking",
  );
  assertUserFocusKept(userFront, "Rust menu safety guards");
  phase = "cleanup";
  await client.callTool(
    { name: "mcu_rust_turn_ended", arguments: {} },
    { timeout: 30_000 },
  );
  await client.close();
  const exited = new Promise<number | null>((resolveExit) =>
    app?.once("exit", resolveExit),
  );
  await writeFile(stopPath, "stop\n");
  let exitTimer: ReturnType<typeof setTimeout> | undefined;
  try {
    hostExit = await Promise.race([
      exited,
      new Promise<never>((_, reject) => {
        exitTimer = setTimeout(
          () => reject(new Error("menu host did not exit")),
          5_000,
        );
      }),
    ]);
  } finally {
    clearTimeout(exitTimer);
  }
  assert.equal(hostExit, 0);
  assert.equal(existsSync(socketPath), false);
  assert.equal(stderr, "");
  const trace = await readFile(tracePath, "utf8");
  verifyMenuCancellationTrace(trace, records);
  for (const content of [
    "Stalled Command",
    "Enabled Child",
    "Services localisés",
    "hello world",
    "Guard Probes",
    "shortcut-private-8361",
  ])
    assert.equal(
      trace.includes(content),
      false,
      "telemetry excludes menu and AX content",
    );
}
try {
  await mkdir(artifact, { recursive: true, mode: 0o700 });
  if (failureProbe === "setup")
    throw new Error("deliberate menu suite setup failure");
  if (failureProbe === "compile") {
    phase = "compile";
    execFileSync(
      "xcrun",
      ["swiftc", resolve(artifact, "missing-menu-fixture.swift")],
      { cwd: root, stdio: "pipe" },
    );
    throw new Error("compiler unexpectedly accepted a missing source");
  }
  if (failureProbe !== "cleanup") {
    if (failureProbe) throw new Error("unknown failure artifact probe");
    await exerciseMenus();
  }
} catch (error) {
  failure = error instanceof Error ? error : new Error(String(error));
  failurePhase = phase;
} finally {
  cleanupErrors = await cleanupMenuSuite({
    client,
    app,
    fixture,
    userFront,
    failureProbe,
  });
  if (!failure && cleanupErrors.length) {
    failure = new Error("menu suite cleanup failed");
    failurePhase = "cleanup";
  }
  await mkdir(artifact, { recursive: true, mode: 0o700 });
  const commandFailure = failure as
    | { stdout?: Buffer; stderr?: Buffer }
    | undefined;
  for (const [name, bytes] of [
    ["stdout", commandFailure?.stdout],
    ["stderr", commandFailure?.stderr],
  ] as const) {
    if (!bytes?.length) continue;
    try {
      await writeFile(resolve(artifact, `failure-${name}.log`), bytes);
    } catch (error) {
      cleanupErrors.push({ phase: `failure-${name}`, error: String(error) });
    }
  }
  const resultPath = resolve(artifact, "result.json");
  await writeFile(
    `${resultPath}.tmp`,
    `${JSON.stringify({ outcome: failure ? "failed" : "passed", error: failure instanceof Error ? failure.stack : failure, failurePhase, cleanupErrors, fixtureStarted: fixture !== undefined, hostStarted: app !== undefined, userFront, records, hostExit, stderr, socketRemoved: !existsSync(socketPath) }, null, 2)}\n`,
  );
  await rename(`${resultPath}.tmp`, resultPath);
}
if (failure) throw failure;
console.log(`rust menus passed: ${artifact}`);
