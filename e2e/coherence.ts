// Repeat: bun run build && bun e2e/coherence.ts
// Real MCP, AppKit windows, ScreenCaptureKit pixels, AX notifications and Vision OCR.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { productLaunch } from "../scripts/product-entrypoints.js";
import { phase1 } from "./coherence-phase-01.js";
import { phase2 } from "./coherence-phase-02.js";
import { phase3 } from "./coherence-phase-03.js";
import { socketPath } from "./socket-dir.js";
import { stageTestWorker } from "./test-worker.js";

export const root = resolve(import.meta.dir, "..");
export const dir = resolve(root, `artifacts/coherence-${Date.now()}`);
export const fixtureApp = resolve(root, "build/macOS Computer Use Fixture.app");
await mkdir(resolve(fixtureApp, "Contents/MacOS"), { recursive: true });
await mkdir(dir, { recursive: true });
await writeFile(
  resolve(fixtureApp, "Contents/Info.plist"),
  `<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>dev.novnski.macos-computer-use.fixture</string><key>CFBundleName</key><string>macOS Computer Use Fixture</string><key>CFBundleExecutable</key><string>macos-computer-use-fixture</string><key>CFBundlePackageType</key><string>APPL</string></dict></plist>`,
);
for (const [name, args] of [
  [
    "probe",
    ["clang", "-c", "e2e/AlertProbe.c", "-o", resolve(dir, "AlertProbe.o")],
  ],
  [
    "fixture",
    [
      "swiftc",
      "-swift-version",
      "5",
      "-framework",
      "AppKit",
      "e2e/Fixture.swift",
      resolve(dir, "AlertProbe.o"),
      "-o",
      resolve(fixtureApp, "Contents/MacOS/macos-computer-use-fixture"),
    ],
  ],
  ["ocr", ["swiftc", "e2e/ImageText.swift", "-o", resolve(dir, "image-text")]],
] as const) {
  const result = spawnSync("xcrun", args, { cwd: root, encoding: "utf8" });
  await writeFile(
    resolve(dir, `compile-${name}.log`),
    result.stdout + result.stderr,
  );
  assert.equal(result.status, 0, `Compile ${name}; see ${dir}`);
}
process.env.MACOS_COMPUTER_USE_APP_PATH = await stageTestWorker(root);
// An isolated daemon on this run's private socket.
process.env.MACOS_COMPUTER_USE_SOCKET_PATH = socketPath();
process.env.MACOS_COMPUTER_USE_WORKER_MODE = "daemon";
export const { NativeWorker } = await import("../src/native.js");
export const control = new NativeWorker();
export const client = new Client({ name: "coherence-e2e", version: "1" });
await client.connect(
  new StdioClientTransport({
    ...productLaunch(root, "mcp", process.env as Record<string, string>),
    stderr: "pipe",
  }),
);
export const records: Record<string, unknown>[] = [];
export const fixtureStatePath = resolve(dir, "fixture.json");
export const fixtureState = async () =>
  JSON.parse(await readFile(fixtureStatePath, "utf8")) as {
    pid: number;
    clicks: number;
    text: string;
    animating: boolean;
    secondaryWindow: boolean;
    sheet?: boolean;
    sheetFilling?: boolean;
    sheetReads?: number;
    opened?: string[];
    frontmost?: boolean;
  };
export const command = (value: string) =>
  writeFile(`${fixtureStatePath}.cmd`, value);
export async function until<T>(
  read: () => Promise<T>,
  matches: (value: T) => boolean,
) {
  const deadline = Date.now() + 5000;
  while (true) {
    const value = await read();
    if (matches(value)) return value;
    assert.ok(Date.now() < deadline, JSON.stringify(value));
    await Bun.sleep(40);
  }
}
export async function call(
  name: string,
  args: Record<string, unknown>,
  error?: string | true,
) {
  const result = await client.callTool({ name, arguments: args });
  const output = result.structuredContent as
    | { ok: boolean; data?: Record<string, unknown>; error?: { code: string } }
    | undefined;
  records.push({
    name,
    args,
    output:
      output ??
      result.content.map((item) =>
        item.type === "image"
          ? { type: "image", mimeType: item.mimeType }
          : item,
      ),
  });
  if (error) {
    assert.equal(
      result.isError,
      true,
      JSON.stringify(output ?? result.content),
    );
    if (typeof error === "string") assert.equal(output?.error?.code, error);
  } else
    assert.notEqual(
      result.isError,
      true,
      JSON.stringify(output ?? result.content),
    );
  return { result, data: output?.data ?? {} };
}
export type State = {
  observationId: string;
  elements: {
    elementId: string;
    role: string;
    title: string;
    value: string;
    description: string;
    bounds?: { x: number; y: number; width: number; height: number };
  }[];
  windows: {
    windowId: number;
    title: string;
    bounds: { X: number; Y: number; Width: number; Height: number };
  }[];
  screenshot: {
    captureId: string;
    windowId: number;
    pixelWidth: number;
    pixelHeight: number;
    bounds: { x: number; y: number; width: number; height: number };
  };
  coherence: {
    mode: string;
    stateHash: string;
    notificationRegistrations: number;
    notificationsDuringCapture: number;
  };
};
export let pid = 0;
export let aliasPid = 0;
export const aliasApp = resolve(root, "build/MCU Alias Fixture.app");
export let passed = false;
/** Ends the alias copy, only while that pid is still the copy. */
export function stopAlias() {
  if (!aliasPid) return;
  try {
    const command = execFileSync(
      "ps",
      ["-p", String(aliasPid), "-o", "command="],
      { encoding: "utf8" },
    );
    if (command.includes(aliasApp)) process.kill(aliasPid, "SIGTERM");
  } catch {}
  aliasPid = 0;
}
try {
  let { app, stableWindows, state } = await phase1({
    fixtureApp,
    fixtureStatePath,
    get pid() {
      return pid;
    },
    set pid(value) {
      pid = value;
    },
    until,
    fixtureState,
    call,
    aliasApp,
    dir,
    get aliasPid() {
      return aliasPid;
    },
    set aliasPid(value) {
      aliasPid = value;
    },
    records,
    stopAlias,
  });
  const { pair, primaryWindow, button, sheetPair } = await phase2({
    call,
    app,
    dir,
    records,
    get state() {
      return state;
    },
    set state(value) {
      state = value;
    },
    until,
    fixtureState,
    command,
    stableWindows,
  });
  await phase3({
    sheetPair,
    command,
    until,
    fixtureState,
    get state() {
      return state;
    },
    set state(value) {
      state = value;
    },
    call,
    client,
    app,
    button,
    stableWindows,
    pair,
    primaryWindow,
    records,
    get passed() {
      return passed;
    },
    set passed(value) {
      passed = value;
    },
  });
} finally {
  await client.callTool({ name: "turn_ended", arguments: {} }).catch(() => {});
  await client.close();
  if (pid) {
    const processCommand = execFileSync(
      "ps",
      ["-p", String(pid), "-o", "command="],
      { encoding: "utf8" },
    );
    if (processCommand.includes(fixtureApp) && processCommand.includes(dir))
      process.kill(pid, "SIGTERM");
  }
  stopAlias();
  await control.request("shutdown_if_idle").catch(() => {});
  control.close();
  await writeFile(
    resolve(dir, "result.json"),
    JSON.stringify({ passed, records }, null, 2),
  );
  console.log(
    JSON.stringify({ passed, artifact: resolve(dir, "result.json") }),
  );
}
