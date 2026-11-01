// Rust GPUI shell + passive native-engine E2E. Runs only inside the test VM and leaves a JSON
// receipt, structured trace and actual desktop screenshot.
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { chmod, mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { promisify } from "node:util";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import {
  appBinary,
  migrationProbeEnvironment,
  privateEngineEnvironment,
} from "./rust-environment.js";
import { rustObservation } from "./rust-observation-result.js";

const run = promisify(execFile);
assert.equal(process.env.MACOS_COMPUTER_USE_E2E_VM, "1", "VM-only UI suite");
assert.equal(
  (await run("/usr/sbin/sysctl", ["-n", "kern.hv_vmm_present"])).stdout.trim(),
  "1",
);
const root = resolve(import.meta.dir, "..");
const artifact = resolve(root, `artifacts/rust-app-${Date.now()}`);
const privateDirectory = resolve(artifact, "private");
const traceFile = resolve(privateDirectory, "trace.jsonl");
const readyFile = resolve(privateDirectory, "ready");
const engineSocket = resolve(privateDirectory, "engine.sock");
const serverTrace = resolve(privateDirectory, "server-trace.jsonl");
const screenshot = resolve(artifact, "gpui-preview.png");
const binary = appBinary(root);

await mkdir(privateDirectory, { recursive: true, mode: 0o700 });
await chmod(privateDirectory, 0o700);
const menuDriver = resolve(artifact, "control-menu");
const operatorDriver = resolve(artifact, "operator-ax");
await run(
  "xcrun",
  ["swiftc", "e2e/RustControlMenu.swift", "-O", "-o", menuDriver],
  { cwd: root, timeout: 60000 },
);
await run(
  "xcrun",
  ["swiftc", "e2e/RustOperatorAX.swift", "-O", "-o", operatorDriver],
  { cwd: root, timeout: 60000 },
);
const baseEnv = {
  ...process.env,
  MACOS_COMPUTER_USE_TRACE_FILE: traceFile,
  MACOS_COMPUTER_USE_UI_STATE_FILE: resolve(privateDirectory, "ui-state.txt"),
  MACOS_COMPUTER_USE_ACTIVITY_DIR: resolve(privateDirectory, "activity"),
  MACOS_COMPUTER_USE_MIGRATION_SETTINGS_DOMAIN:
    "dev.novnski.macos-computer-use.worker.e2e",
  MACOS_COMPUTER_USE_LOG_STDERR: "0",
  MACOS_COMPUTER_USE_RUN_ID: "rust-app-e2e",
  MACOS_COMPUTER_USE_SUITE: "rust-app",
  MACOS_COMPUTER_USE_TASK_ID: "gpui-native-read",
  MACOS_COMPUTER_USE_EPISODE_ID: "single",
} as Record<string, string>;

const probe = await run(binary, ["--probe-json"], {
  cwd: root,
  env: baseEnv,
  timeout: 10_000,
  maxBuffer: 4 * 1024 * 1024,
});
const snapshot = JSON.parse(probe.stdout) as {
  runtime: string;
  phase: string;
  platform: {
    os: string;
    architecture: string;
    osVersion: string;
    gpuiShell: boolean;
  };
  permissions: {
    accessibility: boolean;
    screenRecording: boolean;
    passive: boolean;
  };
  applications: {
    frontmost?: { name: string; pid: number };
    running: { name: string; pid: number }[];
  };
};
assert.equal(snapshot.runtime, "rust");
assert.equal(snapshot.phase, "native_read_path");
assert.equal(snapshot.platform.os, "macos");
assert.equal(snapshot.platform.architecture, "arm64");
assert.equal(snapshot.platform.gpuiShell, true);
assert.match(snapshot.platform.osVersion, /macOS/i);
assert.equal(snapshot.permissions.passive, true);
assert.equal(typeof snapshot.permissions.accessibility, "boolean");
assert.equal(typeof snapshot.permissions.screenRecording, "boolean");
assert.ok(
  snapshot.applications.running.length > 0,
  "native app discovery returns running apps",
);

let appStderr = "";
const app = spawn(binary, [], {
  cwd: root,
  env: privateEngineEnvironment(
    root,
    {
      ...baseEnv,
      MACOS_COMPUTER_USE_RUST_APP_PREVIEW: "1",
      MACOS_COMPUTER_USE_ENGINE_SOCKET: engineSocket,
      MACOS_COMPUTER_USE_READY_FILE: readyFile,
      MACOS_COMPUTER_USE_EXIT_AFTER_MS: "60000",
    },
    "app",
  ),
  stdio: ["ignore", "pipe", "pipe"],
});
app.stderr.setEncoding("utf8");
app.stderr.on("data", (chunk: string) => {
  appStderr += chunk;
});

const readyDeadline = Date.now() + 10_000;
while (Date.now() < readyDeadline) {
  if (await stat(readyFile).catch(() => undefined)) break;
  await new Promise((resolveWait) => setTimeout(resolveWait, 50));
}
assert.ok(
  await stat(readyFile).catch(() => undefined),
  "GPUI preview reports ready",
);
const engineSocketStat = await stat(engineSocket);
assert.equal(engineSocketStat.isSocket(), true);
assert.equal(engineSocketStat.mode & 0o777, 0o600);

const transport = new StdioClientTransport({
  command: resolve(root, "dist/mcu-server"),
  env: migrationProbeEnvironment({
    ...baseEnv,
    MACOS_COMPUTER_USE_MIGRATION_PROBE: "1",
    MACOS_COMPUTER_USE_ENGINE_SOCKET: engineSocket,
    MACOS_COMPUTER_USE_TRACE_FILE: serverTrace,
  }),
  stderr: "pipe",
});
let serverStderr = "";
transport.stderr?.on("data", (chunk) => {
  serverStderr += String(chunk);
});
const client = new Client({ name: "rust-headed-engine-e2e", version: "1" });
await client.connect(transport);
const targetPid = snapshot.applications.frontmost?.pid;
assert.ok(
  targetPid,
  "probe captured a frontmost target before the preview activated",
);
const remoteObserve = await client.callTool(
  {
    name: "mcu_rust_observe",
    arguments: { app: String(targetPid), limit: 20, max_depth: 6 },
  },
  { timeout: 30_000 },
);
const remoteObserveText =
  remoteObserve.content.find((item) => item.type === "text")?.text ?? "";
assert.equal(remoteObserve.isError, false, remoteObserveText);
const remoteObservation = rustObservation<{
  app: { pid: number };
  elements: unknown[];
}>(remoteObserve);
assert.equal(remoteObservation.app.pid, targetPid);
assert.ok(remoteObservation.elements.length > 0);
const controlReadbacks: unknown[] = [];
for (const [title, paused, stoppedAll] of [
  ["Pause computer use", true, false],
  ["Resume computer use", false, false],
  ["Stop all computer use", true, true],
  ["Resume computer use", false, false],
] as const) {
  assert(app.pid);
  await run(menuDriver, [String(app.pid), title], { timeout: 5000 });
  let actual: { paused?: boolean; stoppedAll?: boolean } = {};
  const deadline = Date.now() + 3000;
  while (Date.now() < deadline) {
    const reply = await client.callTool({
      name: "mcu_rust_operator_status",
      arguments: {},
    });
    actual = JSON.parse(
      reply.content
        .filter((item) => item.type === "text")
        .map((item) => item.text)
        .join("\n"),
    );
    if (actual.paused === paused && actual.stoppedAll === stoppedAll) break;
    await new Promise((resolveWait) => setTimeout(resolveWait, 30));
  }
  assert.equal(actual.paused, paused, title);
  assert.equal(actual.stoppedAll, stoppedAll, title);
  controlReadbacks.push({ title, actual });
}
await client.close();
assert.equal(serverStderr, "");

await run("screencapture", ["-x", screenshot], { timeout: 10_000 });
const pixels = await readFile(screenshot);
assert.equal(pixels.subarray(0, 8).toString("hex"), "89504e470d0a1a0a");
assert.ok(
  pixels.length > 10_000,
  `desktop capture is non-empty (${pixels.length} bytes)`,
);
const imageText = resolve(artifact, "image-text");
await run("xcrun", ["swiftc", "e2e/ImageText.swift", "-O", "-o", imageText], {
  cwd: root,
  timeout: 60_000,
});
const recognized = JSON.parse(
  (await run(imageText, [screenshot], { timeout: 30_000 })).stdout,
) as string[];
assert.ok(
  recognized.some((line) => /Permissions and control|Computer Use/i.test(line)),
  `operator title is visible in real pixels: ${JSON.stringify(recognized)}`,
);
assert.ok(
  recognized.some((line) => /Accessibility/i.test(line)),
  `GPUI permission content is visible in real pixels: ${JSON.stringify(recognized)}`,
);

const settingsViews: unknown[] = [];
for (const [menu, expected, name] of [
  ["Settings…", /General|Action sounds/i, "settings"],
  ["Activity Timeline…", /Activity Timeline|Record activity/i, "activity"],
] as const) {
  assert(app.pid);
  await run(menuDriver, [String(app.pid), menu], { timeout: 5000 });
  const path = resolve(artifact, `${name}.png`);
  const deadline = Date.now() + 5000;
  let text: string[] = [];
  do {
    await run("screencapture", ["-x", path], { timeout: 10000 });
    text = JSON.parse(
      (await run(imageText, [path], { timeout: 30000 })).stdout,
    ) as string[];
    if (text.some((line) => expected.test(line))) break;
    await new Promise((resolveWait) => setTimeout(resolveWait, 100));
  } while (Date.now() < deadline);
  const actualPage = await readFile(
    resolve(privateDirectory, "ui-state.txt"),
    "utf8",
  ).catch(() => "missing");
  assert(
    text.some((line) => expected.test(line)),
    `${menu}; page readback=${actualPage}; actual pixels: ${JSON.stringify(text)}`,
  );
  settingsViews.push({ menu, path, text });
  const controls = JSON.parse(
    (await run(operatorDriver, [String(app.pid), "dump"], { timeout: 10000 }))
      .stdout,
  ) as { id: string; role: string; value?: unknown }[];
  await writeFile(
    resolve(artifact, `${name}-ax.json`),
    JSON.stringify(controls, null, 2),
  );
  if (name === "settings") {
    assert(
      controls.some((c) => c.id === "menuBarAlways" && c.role === "AXCheckBox"),
      "menu preference is a real accessible checkbox",
    );
    const before = controls.find((c) => c.id === "menuBarAlways")?.value;
    await run(operatorDriver, [String(app.pid), "press", "menuBarAlways"], {
      timeout: 10000,
    });
    const until = Date.now() + 3000;
    let actual: unknown;
    do {
      actual = JSON.parse(
        (
          await run(
            operatorDriver,
            [String(app.pid), "value", "menuBarAlways"],
            { timeout: 10000 },
          )
        ).stdout,
      ).value;
      if (actual !== before) break;
      await new Promise((done) => setTimeout(done, 50));
    } while (Date.now() < until);
    assert.notEqual(
      actual,
      before,
      "native checkbox action has actual preference readback",
    );
    settingsViews.push({ preference: "menuBarAlways", before, actual });
    await run(operatorDriver, [String(app.pid), "press", "menuBarAlways"], {
      timeout: 10000,
    });
  } else {
    assert(
      controls.some((c) => c.id === "activity.table" && c.role === "AXTable"),
      "timeline is a native accessible table",
    );
    assert(
      controls.some((c) => c.id === "thumbnails" && c.role === "AXCheckBox"),
    );
    assert(
      controls.some(
        (c) => c.id === "displayAwakeAllowed" && c.role === "AXCheckBox",
      ),
    );
  }
}
await run(menuDriver, [String(app.pid), "Capture Privacy…"], { timeout: 5000 });
const privacyControls = JSON.parse(
  (await run(operatorDriver, [String(app.pid), "dump"], { timeout: 10000 }))
    .stdout,
);
await writeFile(
  resolve(artifact, "capture-privacy-ax.json"),
  JSON.stringify(privacyControls, null, 2),
);
assert(
  privacyControls.some((c: { id: string }) =>
    c.id.startsWith("capturePrivacy."),
  ),
  "capture exclusion controls are real app-derived checkboxes",
);
await writeFile(
  resolve(artifact, "settings-activity-views.json"),
  JSON.stringify(settingsViews, null, 2),
);
assert(app.pid);
const appExit = new Promise<{
  code: number | null;
  signal: NodeJS.Signals | null;
}>((resolveExit) => {
  if (app.exitCode !== null || app.signalCode !== null)
    resolveExit({ code: app.exitCode, signal: app.signalCode });
  else app.once("exit", (code, signal) => resolveExit({ code, signal }));
});
// Quit through the actual menu; the timer is only a bounded fallback for a failed UI path.
await run(menuDriver, [String(app.pid), "Quit Computer Use"], {
  timeout: 5000,
}).catch(() => {});
const exit = await Promise.race([
  appExit,
  new Promise<never>((_, reject) =>
    setTimeout(
      () =>
        reject(new Error("GPUI preview did not exit after its Quit action")),
      10_000,
    ),
  ),
]);
assert.deepEqual(exit, { code: 0, signal: null }, appStderr);
assert.equal(
  existsSync(engineSocket),
  false,
  "GPUI quit removed its engine socket",
);

const trace = (await readFile(traceFile, "utf8"))
  .trim()
  .split("\n")
  .map((line) => JSON.parse(line) as Record<string, unknown>);
assert.ok(trace.some((event) => event.event === "span_end"));
assert.ok(trace.some((event) => event.event === "gpui_start"));
assert.ok(trace.some((event) => event.event === "gpui_stop"));
assert.ok(trace.some((event) => event.event === "engine_host_start"));
assert.ok(trace.some((event) => event.event === "engine_host_stop"));
const serverEvents = (await readFile(serverTrace, "utf8"))
  .trim()
  .split("\n")
  .map((line) => JSON.parse(line) as Record<string, unknown>);
assert.equal(
  serverEvents.some((event) =>
    (
      (event.fields as Record<string, unknown> | undefined)?.operation as
        | string
        | undefined
    )?.startsWith("engine."),
  ),
  false,
  "headed connected server embeds no engine",
);
const mcpTraceIds = new Set(
  serverEvents
    .filter(
      (event) =>
        (event.fields as Record<string, unknown> | undefined)?.operation ===
        "mcp.rust_observe",
    )
    .map((event) => event.traceId as string),
);
assert.ok(
  trace.some(
    (event) =>
      (event.fields as Record<string, unknown> | undefined)?.operation ===
        "engine.observe" && mcpTraceIds.has(event.traceId as string),
  ),
  "headed app engine span preserves the MCP trace id",
);

await writeFile(
  resolve(artifact, "result.json"),
  `${JSON.stringify(
    {
      outcome: "passed",
      binary,
      snapshot,
      traceEvents: trace.length,
      screenshot,
      screenshotBytes: pixels.length,
      recognized,
      remoteObservation,
      controlReadbacks,
      socketMode: (engineSocketStat.mode & 0o777).toString(8),
      socketRemoved: !existsSync(engineSocket),
      serverTraceEvents: serverEvents.length,
    },
    null,
    2,
  )}\n`,
);
console.log(`rust app passed: ${artifact}`);
