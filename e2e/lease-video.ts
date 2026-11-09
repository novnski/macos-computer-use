// Repeat: bun run build && lockf -t 5400 -k ~/Library/Caches/macos-computer-use/e2e-suite.lock bun e2e/lease-video.ts
// Drives the real MCP server and an isolated worker daemon against two own fixture apps.
// Always (background only): the foreground policy refuses leases and activation without
// activating anything, and session video (both engines, duration bound, turn end, SIGTERM).
// Only with MACOS_COMPUTER_USE_E2E_FOREGROUND=1 (takes the user's focus): the policy is set to
// "always" from the menu-bar item and restored afterwards, then foreground leases (formatted
// paste, key equivalent + pointer restore, two abort paths, busy user) and the menu-bar
// per-app/operator Stop of a recording. Keep the keyboard and pointer still in that mode.
// Writes artifacts/lease-video-<timestamp>/result.json plus recorded .mp4 files and frames.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { productLaunch } from "../scripts/product-entrypoints.js";
import {
  assertUserFocusKept,
  foregroundSkipReason,
  foregroundTests,
  frontmostApp,
} from "./focus-guard.js";
import { phase1 } from "./lease-video-phase-01.js";
import { phase2 } from "./lease-video-phase-02.js";
import { phase3 } from "./lease-video-phase-03.js";
import { signForTests } from "./sign.js";
import { cleanupSocketDirectory, socketPath } from "./socket-dir.js";
import { stageTestWorker } from "./test-worker.js";

export const root = resolve(import.meta.dir, "..");
export const stamp = new Date().toISOString().replace(/[:.]/g, "-");
export const dir = resolve(root, `artifacts/lease-video-${stamp}`);
export const recordings = resolve(dir, "recordings");
await mkdir(recordings, { recursive: true });
// The one stable test-worker path keeps a single Screen Recording approval for every suite.
export const workerApp = await stageTestWorker(root);
// An isolated daemon on this run's private socket.
export const socket = socketPath();

export type Check = {
  name: string;
  status: "passed" | "failed" | "blocked" | "skipped";
  detail?: unknown;
};
export const checks: Check[] = [];
export const steps: Record<string, unknown>[] = [];
export function check(name: string, ok: boolean, detail?: unknown) {
  checks.push({ name, status: ok ? "passed" : "failed", detail });
  if (!ok) console.error(`FAILED: ${name} ${JSON.stringify(detail)}`);
}
export function blocked(name: string, detail: unknown) {
  checks.push({ name, status: "blocked", detail });
}
export function skipped(name: string, detail: unknown = foregroundSkipReason) {
  checks.push({ name, status: "skipped", detail });
}
export function run(command: string, args: string[], label: string) {
  const result = spawnSync(command, args, { cwd: root, encoding: "utf8" });
  assert.equal(
    result.status,
    0,
    `${label}: ${result.stdout}${result.stderr}`.slice(0, 2000),
  );
  return result.stdout;
}

// Own fixture apps (one source, two bundle IDs), helpers and the external-input injector.
export const fixtureBinary = resolve(dir, "lease-video-fixture");
run(
  "xcrun",
  [
    "swiftc",
    "-swift-version",
    "5",
    "e2e/LeaseVideoFixture.swift",
    "-o",
    fixtureBinary,
  ],
  "fixture",
);
export const tools = resolve(dir, "lease-video-tools");
run(
  "xcrun",
  ["swiftc", "-swift-version", "5", "e2e/LeaseVideoTools.swift", "-o", tools],
  "tools",
);
export const injector = resolve(dir, "external-input");
run(
  "xcrun",
  ["swiftc", "e2e/ExternalInput.swift", "-o", injector],
  "external input",
);
export const operatorMenuHelper = resolve(dir, "operator-menu");
run(
  "xcrun",
  ["swiftc", "e2e/RustOperatorMenu.swift", "-o", operatorMenuHelper],
  "Rust operator menu helper",
);
export const menuHelper = resolve(dir, "menu");
run("xcrun", ["swiftc", "e2e/SetupAX.swift", "-o", menuHelper], "menu helper");
export const roles = ["user", "target"] as const;
export const apps: Record<(typeof roles)[number], string> = {
  user: resolve(root, "build/Lease Video User.app"),
  target: resolve(root, "build/Lease Video Target.app"),
};
for (const role of roles) {
  const contents = resolve(apps[role], "Contents");
  await mkdir(resolve(contents, "MacOS"), { recursive: true });
  const name = role === "user" ? "Lease Video User" : "Lease Video Target";
  await writeFile(
    resolve(contents, "Info.plist"),
    `<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>dev.novnski.macos-computer-use.fixture.leasevideo.${role}</string><key>CFBundleName</key><string>${name}</string><key>CFBundleExecutable</key><string>lease-video-fixture</string><key>CFBundlePackageType</key><string>APPL</string></dict></plist>`,
  );
  run(
    "cp",
    [fixtureBinary, resolve(contents, "MacOS/lease-video-fixture")],
    "copy",
  );
  signForTests(apps[role]);
}

export type FixtureState = {
  pid: number;
  active: boolean;
  activations: number;
  firstResponder: string;
  selection: { location?: number; length?: number };
  richText: string;
  boldText: string;
  shortcutCount: number;
  warps: { fromX: number; fromY: number; toX: number; toY: number }[];
  events: { type: number; key: number; flags: number; active: boolean }[];
  animationFrame: number;
};
export const statePath = (role: string) => resolve(dir, `${role}-state.json`);
export const state = async (role: "user" | "target"): Promise<FixtureState> =>
  JSON.parse(await readFile(statePath(role), "utf8"));
export async function until<T>(
  read: () => Promise<T>,
  matches: (value: T) => boolean,
  label: string,
  timeout = 8000,
): Promise<T> {
  const end = Date.now() + timeout;
  let last: T | undefined;
  while (Date.now() < end) {
    try {
      last = await read();
      if (matches(last)) return last;
    } catch {}
    await Bun.sleep(30);
  }
  throw new Error(`Timed out: ${label} ${JSON.stringify(last)?.slice(0, 600)}`);
}
export function clipboard(
  operation: string,
  data: Record<string, unknown> = {},
) {
  const result = spawnSync(resolve(root, "dist/clipboard-bridge"), {
    input: JSON.stringify({ operation, ...data }),
    encoding: "utf8",
    // The user's clipboard can exceed spawnSync's 1 MB default (an image, a long document).
    maxBuffer: 256 * 1024 * 1024,
  });
  const parsed = JSON.parse(result.stdout);
  assert.equal(parsed.ok, true, `clipboard ${operation}`);
  return parsed.result;
}
export function probe(file: string) {
  return JSON.parse(
    execFileSync(tools, ["probe", file, resolve(dir, "frames")], {
      encoding: "utf8",
    }),
  ) as {
    playable: boolean;
    durationSeconds: number;
    decodedFrames: number;
    changedFrames: number;
    firstLastMeanDifference: number;
    readerStatus: string;
    width: number;
    height: number;
  };
}

async function connectClient() {
  const connection = new Client({ name: "lease-video-e2e", version: "0.1.0" });
  try {
    await connection.connect(
      new StdioClientTransport({
        ...productLaunch(root, "mcp", {
          ...process.env,
          MACOS_COMPUTER_USE_APP_PATH: workerApp,
          MACOS_COMPUTER_USE_SOCKET_PATH: socket,
          MACOS_COMPUTER_USE_WORKER_MODE: "daemon",
        } as Record<string, string>),
        cwd: dir,
        stderr: "pipe",
      }),
    );
    return connection;
  } catch (error) {
    await connection.close().catch(() => {});
    throw error;
  }
}
export let client = await connectClient();
/** Call only after this suite observed its old isolated engine exit. No action is replayed. */
export async function reconnectAfterEngineExit() {
  await client.close().catch(() => {});
  client = await connectClient();
}

export type Result = {
  ok: boolean;
  data: Record<string, unknown>;
  error?: { code: string; message: string };
};
export async function call(
  name: string,
  args: Record<string, unknown> = {},
): Promise<Result> {
  const result = await client.callTool({ name, arguments: args });
  const structured = result.structuredContent as Result | undefined;
  const row = structured ?? {
    ok: !result.isError,
    data: {},
    content: result.content,
  };
  steps.push({ at: new Date().toISOString(), name, args, result: row });
  return {
    ok: structured?.ok ?? !result.isError,
    data: structured?.data ?? {},
    error: structured?.error,
  };
}
export async function js(code: string): Promise<string> {
  const result = await client.callTool({ name: "js", arguments: { code } });
  const text = (result.content as { type: string; text?: string }[])
    .map((item) => item.text ?? "")
    .join("\n");
  steps.push({ at: new Date().toISOString(), name: "js", code, text });
  return text;
}
export const permissions = async () => (await call("macos_permissions")).data;
export const pointer = async () =>
  (await permissions()).hardwarePointer as { x: number; y: number };
export const samePoint = (
  a: { x: number; y: number },
  b: { x: number; y: number },
  tolerance = 0.6,
) => Math.abs(a.x - b.x) <= tolerance && Math.abs(a.y - b.y) <= tolerance;
/** A fresh observation whose input monitor is quiet and acknowledged. */
export async function observeTarget() {
  let data: Record<string, unknown> = {};
  for (let attempt = 0; attempt < 12; attempt++) {
    data = (await call("macos_observe", { app: String(pids.target) })).data;
    const intervention = data.intervention as
      | { requiresRequery?: boolean }
      | undefined;
    if (intervention?.requiresRequery === false) break;
    await Bun.sleep(800);
  }
  return data as { observationId: string; windows: { windowId: number }[] };
}
export async function userRestored(label: string, before: FixtureState) {
  const after = await until(
    () => state("user"),
    (row) => row.active && row.firstResponder === "lease-user-field",
    `${label}: user app active with its field focused`,
    4000,
  ).catch(() => undefined);
  const now = await state("user");
  check(
    `${label}: user app frontmost again with the same focused field`,
    Boolean(after),
    {
      firstResponder: now.firstResponder,
      active: now.active,
    },
  );
  check(
    `${label}: frontmost pid is the user app`,
    Number((await permissions()).frontmostPid) === pids.user,
  );
  check(
    `${label}: same text selection in the user field`,
    now.selection.location === before.selection.location &&
      now.selection.length === before.selection.length,
    { before: before.selection, after: now.selection },
  );
}
export function hidIdle() {
  return JSON.parse(execFileSync(tools, ["idle"], { encoding: "utf8" })) as {
    seconds: number;
    pointerSeconds: number;
  };
}
/** Leases wait for an idle user anyway; waiting here keeps a person at the Mac from failing steps. */
export async function quietUser(label: string) {
  const end = Date.now() + 60000;
  while (Date.now() < end) {
    if (hidIdle().seconds >= 1.5) return;
    await Bun.sleep(250);
  }
  steps.push({ userNotQuiet: label });
}
/** A pointer check means nothing if the person at the Mac moved the pointer during the step. */
export function pointerCheck(
  name: string,
  ok: boolean,
  startedAt: number,
  detail: Record<string, unknown>,
) {
  if (!ok && hidIdle().pointerSeconds * 1000 < Date.now() - startedAt)
    blocked(name, {
      reason: "the user moved the pointer during this step",
      ...detail,
    });
  else check(name, ok, detail);
}
export function shiftReleased(events: FixtureState["events"]) {
  const flags = events.filter((event) => event.type === 12);
  const down = flags.findIndex((event) => (event.flags & 0x20000) !== 0);
  return (
    down >= 0 &&
    flags.slice(down + 1).some((event) => (event.flags & 0x20000) === 0)
  );
}
export function workerCommand(pid: number) {
  try {
    return execFileSync("ps", ["-p", String(pid), "-o", "command="], {
      encoding: "utf8",
    });
  } catch {
    return "";
  }
}

/** Only signal the staged worker PID that actually holds this run's private engine socket. */
export function isolatedDaemon(pid: number) {
  if (!Number.isInteger(pid) || pid <= 1) return false;
  const executable = resolve(
    workerApp,
    "Contents/MacOS/macos-computer-use-worker",
  );
  const command = workerCommand(pid).trim();
  if (command !== executable && !command.startsWith(`${executable} `))
    return false;
  const descriptors = spawnSync(
    "/usr/sbin/lsof",
    ["-n", "-a", "-p", String(pid), "-U", "-Fn"],
    { encoding: "utf8" },
  );
  return (
    descriptors.status === 0 &&
    descriptors.stdout
      .split("\n")
      .some((line) => line.split(" type=")[0] === `n${socket}.engine`)
  );
}

export const pids = { user: 0, target: 0 };
export const focusBefore = frontmostApp();
/** True when a test app took the foreground; a user switching apps is only recorded. */
export function focusChanged(label: string) {
  try {
    const result = assertUserFocusKept(focusBefore, label);
    if (result.userSwitched) steps.push({ userSwitchedApps: label, ...result });
    return false;
  } catch (error) {
    steps.push({ focusTaken: label, error: String(error) });
    return true;
  }
}
export let originalPolicy: { mode: string; idleSeconds: number } | undefined;
export let policyChanged = false;
// The Rust app moved the legacy status-menu "Apps in front" submenu into Settings: the status
// menu's "Settings…" opens the General page, whose "Bring apps forward" pop-up sets the policy.
export const policyLabels: Record<string, string> = {
  never: "Never",
  when_idle: "When idle",
  always: "Always",
};
/** Only the user (here: the opted-in test process, through Accessibility like a user) sets it. */
export async function setPolicy(mode: string) {
  const pid = String(Number((await permissions()).pid));
  const helper = (...args: string[]) =>
    JSON.parse(
      spawnSync(menuHelper, args, { encoding: "utf8" }).stdout || "{}",
    ) as Record<string, unknown>;
  const opened = helper("menu", pid, "Settings…");
  let picked: Record<string, unknown> = {};
  for (let attempt = 0; attempt < 20; attempt++) {
    picked = helper(
      "popup",
      pid,
      "foreground.policy",
      policyLabels[mode] ?? "",
    );
    // A pop-up whose menu had not opened yet reports item_not_found; press it again.
    if (
      picked.ok === true ||
      !["not_found", "item_not_found"].includes(String(picked.error))
    )
      break;
    await Bun.sleep(150);
  }
  const closed = helper("close", pid);
  // Opening Settings brought the worker forward, as it would for a user; give their app back.
  if (focusBefore.bundleId && frontmostApp().pid !== focusBefore.pid)
    execFileSync("open", ["-b", focusBefore.bundleId]);
  // The pop-up's action reaches the engine asynchronously; read back for up to 3 s.
  let now: string | undefined;
  for (let attempt = 0; attempt < 20; attempt++) {
    now = ((await permissions()).foregroundPolicy as { mode?: string })?.mode;
    if (now === mode) break;
    await Bun.sleep(150);
  }
  check(
    `Settings "Bring apps forward" set the foreground policy to ${mode}`,
    now === mode,
    { opened, picked, closed, now },
  );
  policyChanged = now !== originalPolicy?.mode;
}
// LEASE_VIDEO_SECTIONS=lease or =video runs one half; the default runs both.
export const sections = new Set(
  (process.env.LEASE_VIDEO_SECTIONS ?? "lease,video").split(","),
);
export let originalFrontmost = 0;
export let originalClipboard: unknown;
export const owned = {
  items: [
    {
      entries: [
        { mimeType: "text/plain", text: "lease-video owned clipboard" },
      ],
    },
  ],
};
export let fatal: string | undefined;
export let screenRecording = false;
export let targetWindow = 0;
try {
  await phase1({
    permissions,
    get screenRecording() {
      return screenRecording;
    },
    set screenRecording(value) {
      screenRecording = value;
    },
    get originalFrontmost() {
      return originalFrontmost;
    },
    set originalFrontmost(value) {
      originalFrontmost = value;
    },
    get originalPolicy() {
      return originalPolicy;
    },
    set originalPolicy(value) {
      originalPolicy = value;
    },
    get originalClipboard() {
      return originalClipboard;
    },
    set originalClipboard(value) {
      originalClipboard = value;
    },
    clipboard,
    owned,
    steps,
    apps,
    statePath,
    pids,
    until,
    state,
    call,
    get targetWindow() {
      return targetWindow;
    },
    set targetWindow(value) {
      targetWindow = value;
    },
    pointer,
    check,
    focusChanged,
    skipped,
    observeTarget,
    js,
  });
  await phase2({
    skipped,
    setPolicy,
    apps,
    statePath,
    pids,
    until,
    state,
    call,
    js,
    check,
    observeTarget,
    quietUser,
    pointer,
    steps,
    hidIdle,
    userRestored,
    pointerCheck,
    samePoint,
    clipboard,
    owned,
    injector,
    shiftReleased,
    permissions,
    tools,
    get originalFrontmost() {
      return originalFrontmost;
    },
    set originalFrontmost(value) {
      originalFrontmost = value;
    },
    get originalPolicy() {
      return originalPolicy;
    },
    set originalPolicy(value) {
      originalPolicy = value;
    },
  });
  await phase3({
    sections,
    steps,
    get screenRecording() {
      return screenRecording;
    },
    set screenRecording(value) {
      screenRecording = value;
    },
    blocked,
    call,
    probe,
    check,
    pids,
    state,
    observeTarget,
    get targetWindow() {
      return targetWindow;
    },
    set targetWindow(value) {
      targetWindow = value;
    },
    recordings,
    until,
    dir,
    skipped,
    menuHelper,
    operatorMenuHelper,
    reconnectAfterEngineExit,
    permissions,
    workerCommand,
    isolatedDaemon,
    socket,
  });
} catch (error) {
  fatal =
    error instanceof Error ? `${error.message}\n${error.stack}` : String(error);
  console.error(fatal);
} finally {
  if (policyChanged) {
    // Fallback after a failure: the status item is visible while a task is active.
    await call("macos_observe", { app: String(pids.target) }).catch(() => {});
    if (foregroundTests && originalFrontmost)
      await call("macos_activate_app", {
        app: String(originalFrontmost),
      }).catch(() => {});
    await setPolicy(originalPolicy?.mode ?? "never").catch((error) =>
      check("restored the user's foreground policy", false, String(error)),
    );
  }
  await call("turn_ended").catch(() => {});
  for (const role of roles) {
    const pid = pids[role];
    if (pid && workerCommand(pid).includes(apps[role]))
      process.kill(pid, "SIGTERM");
  }
  if (originalClipboard)
    clipboard("write", originalClipboard as Record<string, unknown>);
  check("the suite kept the user's foreground", !focusChanged("end of suite"));
  const daemon = await permissions().catch(() => undefined);
  await client.close().catch(() => {});
  const cleanup = cleanupSocketDirectory({
    socket: `${socket}.engine`,
    identity: daemon,
  });
  const counts = {
    passed: checks.filter((row) => row.status === "passed").length,
    failed: checks.filter((row) => row.status === "failed").length,
    blocked: checks.filter((row) => row.status === "blocked").length,
    skipped: checks.filter((row) => row.status === "skipped").length,
  };
  const passed = !fatal && counts.failed === 0 && cleanup.outcome === "passed";
  await writeFile(
    resolve(dir, "result.json"),
    JSON.stringify(
      { passed, counts, fatal, cleanup, worker: workerApp, checks, steps },
      null,
      2,
    ),
  );
  console.log(
    JSON.stringify({ passed, counts, artifact: resolve(dir, "result.json") }),
  );
  process.exit(passed ? 0 : 1);
}
