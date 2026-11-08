// Shared setup for e2e/rust-operator-ui.ts: fixtures, drivers, agents and readback helpers.
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { appendFile, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { productLaunch } from "../scripts/product-entrypoints.js";
import { NativeWorker } from "../src/native.js";
import { type BackgroundApp, launchInBackground } from "./focus-guard.js";
import { startPromptWatch } from "./prompt-watch.js";
import { signForTests } from "./sign.js";
import { socketPath } from "./socket-dir.js";
import { endFixtureProcesses, stageTestWorker } from "./test-worker.js";

export const root = resolve(import.meta.dir, "..");
await stageTestWorker(root);
export const directory = resolve(
  root,
  `artifacts/rust-operator-ui-${Date.now()}`,
);
await mkdir(directory, { recursive: true });
export const watch = await startPromptWatch(root, [
  "dev.novnski.macos-computer-use.worker",
]);
export const socket = socketPath();
process.env.MACOS_COMPUTER_USE_SOCKET_PATH = socket;
process.env.MACOS_COMPUTER_USE_WORKER_MODE = "daemon";
const domain = "dev.novnski.macos-computer-use.worker.e2e";
export const fixtureDir = resolve(root, "build/operator-ui-fixtures");
export const deleteDomain = () => {
  spawnSync("defaults", ["delete", domain], { stdio: "pipe" });
};
process.on("exit", () => {
  deleteDomain();
  endFixtureProcesses(fixtureDir);
});
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const)
  process.on(signal, () => process.exit(130));

type Check = { name: string; ok: boolean; details?: unknown };
export const checks: Check[] = [];
export const records: Record<string, unknown> = {};
export const check = (name: string, ok: boolean, details?: unknown) => {
  checks.push({ name, ok, details });
  process.stdout.write(`${ok ? "pass" : "FAIL"} ${name}\n`);
};
export const sleep = (ms: number) =>
  new Promise((done) => setTimeout(done, ms));
export async function until<T>(
  read: () => Promise<T>,
  done: (value: T) => boolean,
  timeoutMs = 5000,
) {
  const deadline = Date.now() + timeoutMs;
  let value = await read();
  while (!done(value) && Date.now() < deadline) {
    await sleep(100);
    value = await read();
  }
  return { value, ok: done(value) };
}
const compile = (source: string, output: string) => {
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
  signForTests(output);
};

await rm(fixtureDir, { recursive: true, force: true });
await mkdir(fixtureDir, { recursive: true });
const binary = resolve(fixtureDir, "interface-fixture");
compile("e2e/InterfaceFixture.swift", binary);
const menuDriver = resolve(directory, "operator-menu");
const axDriver = resolve(directory, "operator-ax");
export const imageText = resolve(directory, "image-text");
compile("e2e/RustOperatorMenu.swift", menuDriver);
compile("e2e/RustOperatorAX.swift", axDriver);
compile("e2e/ImageText.swift", imageText);

export const roles = {
  a: {
    id: "dev.novnski.macos-computer-use.fixture.operator-a",
    name: "Operator Target A",
  },
  b: {
    id: "dev.novnski.macos-computer-use.fixture.operator-b",
    name: "Operator Target B",
  },
} as const;
export type Role = keyof typeof roles;
const statePath = (role: Role) => resolve(directory, `fixture-${role}.json`);
/** Moves a fixture's window by its own control file, the way a user would, and raises it. */
export const place = async (role: Role, x: number, y: number) => {
  const state = () =>
    readFile(statePath(role), "utf8").then(
      (text) => JSON.parse(text) as { handled: number },
    );
  const control = resolve(directory, `control-${role}.txt`);
  const number = (await state()).handled + 1;
  await appendFile(control, `${number} move ${x} ${y}\n${number + 1} raise\n`);
  await until(state, (value) => value.handled >= number + 1, 3000);
};
export const presses = async (role: Role) =>
  (
    JSON.parse(await readFile(statePath(role), "utf8")) as {
      presses: number;
      pid: number;
    }
  ).presses;
export const apps: BackgroundApp[] = [];
for (const [role, spec] of Object.entries(roles) as [
  Role,
  (typeof roles)[Role],
][]) {
  const app = resolve(fixtureDir, `${spec.name}.app`);
  await mkdir(resolve(app, "Contents/MacOS"), { recursive: true });
  await writeFile(
    resolve(app, "Contents/Info.plist"),
    `<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>${spec.id}</string><key>CFBundleName</key><string>${spec.name}</string><key>CFBundleExecutable</key><string>interface-fixture</string><key>CFBundlePackageType</key><string>APPL</string><key>NSHighResolutionCapable</key><true/></dict></plist>`,
  );
  execFileSync("cp", [
    binary,
    resolve(app, "Contents/MacOS/interface-fixture"),
  ]);
  signForTests(app);
  const control = resolve(directory, `control-${role}.txt`);
  await writeFile(control, "");
  apps.push(
    await launchInBackground(app, [statePath(role), control], async () =>
      existsSync(statePath(role))
        ? (
            JSON.parse(await readFile(statePath(role), "utf8")) as {
              pid: number;
            }
          ).pid
        : undefined,
    ),
  );
}
deleteDomain();

export const connect = async (name: string) => {
  const client = new Client({ name, version: "1" }, {});
  await client.connect(
    new StdioClientTransport({
      ...productLaunch(
        root,
        "mcp",
        Object.fromEntries(
          Object.entries(process.env).filter(
            (entry): entry is [string, string] => entry[1] !== undefined,
          ),
        ),
      ),
      stderr: "pipe",
    }),
  );
  return client;
};
export type Result = {
  ok: boolean;
  data: Record<string, unknown>;
  error?: { code: string; message: string };
};
export const call = async (
  client: Client,
  tool: string,
  args: Record<string, unknown> = {},
): Promise<Result> => {
  const result = await client.callTool({ name: tool, arguments: args });
  const structured = result.structuredContent as Partial<Result> | undefined;
  return {
    ok: !result.isError,
    data: structured?.data ?? {},
    error: structured?.error,
  };
};
/** Observes and presses once. A refused observation counts as the refusal: nothing is replayed. */
export const press = async (client: Client, role: Role): Promise<Result> => {
  const observed = await call(client, "macos_observe", { app: roles[role].id });
  if (!observed.ok) return observed;
  const elements = (observed.data.elements ?? []) as {
    elementId: string;
    title?: string;
  }[];
  const button = elements.find((item) => item.title === "Press");
  if (!button) throw new Error(`no Press button in ${role}`);
  return call(client, "macos_click", {
    observationId: observed.data.observationId,
    elementId: button.elementId,
    summary: `Presses the button in ${roles[role].name}`,
  });
};
export type MenuRow = {
  title: string;
  enabled: boolean;
  sectionHeader?: boolean;
  customView?: boolean;
  detail?: string;
  submenu?: MenuRow[];
};
export type Feedback = {
  paused: boolean;
  stoppedAll: boolean;
  statusItemVisible: boolean;
  setupWindowShown: boolean;
  menu: MenuRow[];
  stoppedTargets: { key: string; name: string; sessions: string[] }[];
  cursors: { label: string; visible: boolean }[];
  settings: Record<string, unknown>;
  abortHotkey: { registered: boolean };
  operatorActionProbe?: { revision: number; last?: string };
  soundProbe?: {
    event: string;
    name: string;
    started: boolean;
    count: number;
  } | null;
};
export const native = new NativeWorker();
let slowSampled = false;
/** Feedback readback. One that is still unanswered after 8 s samples the worker's threads once. */
export const feedback = async () => {
  const watchdog = setTimeout(() => {
    if (slowSampled || workerPid <= 1) return;
    slowSampled = true;
    const file = resolve(directory, "sample-slow-feedback.txt");
    const run = spawnSync(
      "/usr/bin/sample",
      [String(workerPid), "3", "-file", file],
      { encoding: "utf8", timeout: 20_000 },
    );
    records.slowFeedback = {
      at: new Date().toISOString(),
      sample: run.status === 0 ? file : `unavailable: ${run.stderr}`,
    };
  }, 8000);
  try {
    return (await native.request("feedback")) as Feedback;
  } finally {
    clearTimeout(watchdog);
  }
};
export const settled = (done: (state: Feedback) => boolean) =>
  until(feedback, done);
export let workerPid = 0;
export const setWorkerPid = (pid: number) => {
  workerPid = pid;
};
export const driver = (...args: string[]) => {
  const run = spawnSync(menuDriver, [String(workerPid), ...args], {
    encoding: "utf8",
    timeout: 10_000,
  });
  return JSON.parse(run.stdout || "{}") as {
    pressed?: boolean;
    error?: string;
    uncertain?: boolean;
    modifiersReleased?: boolean;
    rows?: unknown[];
  };
};
export const ax = (...args: string[]) =>
  spawnSync(axDriver, [String(workerPid), ...args], {
    encoding: "utf8",
    timeout: 10_000,
  });
/** Takes a retained screenshot until `expected` is recognized in its real pixels. */
export const screenshot = async (name: string, expected: RegExp) => {
  const path = resolve(directory, `${name}.png`);
  const deadline = Date.now() + 6000;
  let text: string[] = [];
  do {
    execFileSync("screencapture", ["-x", path], { timeout: 10_000 });
    text = JSON.parse(
      execFileSync(imageText, [path], { encoding: "utf8", timeout: 30_000 }),
    ) as string[];
    if (text.some((line) => expected.test(line))) break;
    await sleep(200);
  } while (Date.now() < deadline);
  check(
    `${name}: real pixels show ${expected.source}`,
    text.some((line) => expected.test(line)),
    { path, text },
  );
};
export const refused = (result: Result, pattern: RegExp) =>
  !result.ok && pattern.test(`${result.error?.code} ${result.error?.message}`);
export const titles = (rows: MenuRow[]) => rows.map((row) => row.title);
