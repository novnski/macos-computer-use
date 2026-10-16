// Repeat: bun run build && bun e2e/coherence.ts
// Real MCP, AppKit windows, ScreenCaptureKit pixels, AX notifications and Vision OCR.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { stageTestWorker } from "./test-worker.js";

const root = resolve(import.meta.dir, "..");
const dir = resolve(root, `artifacts/coherence-${Date.now()}`);
const fixtureApp = resolve(root, "build/macOS Computer Use Fixture.app");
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
// An isolated daemon; a worktree path would exceed the 104-byte Unix socket limit.
process.env.MACOS_COMPUTER_USE_SOCKET_PATH = resolve(
  homedir(),
  `Library/Caches/macos-computer-use/c-${process.pid}.sock`,
);
process.env.MACOS_COMPUTER_USE_WORKER_MODE = "daemon";
const { NativeWorker } = await import("../src/native.js");
const control = new NativeWorker();
const client = new Client({ name: "coherence-e2e", version: "1" });
await client.connect(
  new StdioClientTransport({
    command: process.execPath,
    args: [resolve(root, "dist/server.js")],
    stderr: "pipe",
    env: process.env as Record<string, string>,
  }),
);
const records: Record<string, unknown>[] = [];
const fixtureStatePath = resolve(dir, "fixture.json");
const fixtureState = async () =>
  JSON.parse(await readFile(fixtureStatePath, "utf8")) as {
    pid: number;
    clicks: number;
    text: string;
    animating: boolean;
    secondaryWindow: boolean;
  };
const command = (value: string) => writeFile(`${fixtureStatePath}.cmd`, value);
async function until<T>(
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
async function call(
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
type State = {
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
let pid = 0;
let passed = false;
try {
  execFileSync("open", ["-g", "-n", fixtureApp, "--args", fixtureStatePath]);
  pid = (
    await until(
      () =>
        fixtureState().catch(() => ({
          pid: 0,
          clicks: 0,
          text: "",
          animating: false,
          secondaryWindow: false,
        })),
      (value) => value.pid > 0,
    )
  ).pid;
  const app = String(pid);
  async function stableWindows(matches: (state: State) => boolean) {
    let previous = "";
    let consecutive = 0;
    return until(
      async () =>
        (await call("macos_observe", { app })).data as unknown as State,
      (value) => {
        const signature = JSON.stringify(value.windows);
        consecutive =
          matches(value) && signature === previous ? consecutive + 1 : 0;
        previous = signature;
        return consecutive >= 2;
      },
    );
  }
  const permission = (await call("macos_permissions", {})).data;
  assert.equal(permission.accessibility, true);
  assert.equal(permission.screenRecording, true);
  let state = (await call("macos_observe", { app })).data as unknown as State;
  const field = state.elements.find(
    (element) => element.description === "Fixture text",
  );
  assert.ok(field);
  await call("macos_set_value", {
    observationId: state.observationId,
    elementId: field.elementId,
    text: "Coherence ready 42",
  });
  await until(fixtureState, (value) => value.text === "Coherence ready 42");
  async function pair(
    name: string,
    windowId?: number,
    expectedText = "Coherence ready 42",
  ) {
    const reply = await call("macos_observe", {
      app,
      includeScreenshot: true,
      windowId,
    });
    const next = reply.data as unknown as State;
    const image = reply.result.content.find((item) => item.type === "image");
    assert.ok(image?.type === "image");
    const bytes = Buffer.from(image.data, "base64");
    assert.equal(bytes.readUInt32BE(16), next.screenshot.pixelWidth);
    assert.equal(bytes.readUInt32BE(20), next.screenshot.pixelHeight);
    assert.equal(next.coherence.mode, "validated_before_after");
    assert.equal(next.coherence.notificationsDuringCapture, 0);
    assert.ok(next.coherence.notificationRegistrations > 0);
    assert.match(next.coherence.stateHash, /^[a-f0-9]{64}$/);
    assert.ok(
      next.windows.some(
        (window) => window.windowId === next.screenshot.windowId,
      ),
    );
    assert.ok(
      next.elements.some(
        (element) =>
          element.value.includes(expectedText) ||
          element.title.includes(expectedText),
      ),
    );
    const path = resolve(dir, `${name}.png`);
    await writeFile(path, bytes);
    const text = JSON.parse(
      execFileSync(resolve(dir, "image-text"), [path], { encoding: "utf8" }),
    ) as string[];
    await writeFile(
      resolve(dir, `${name}-ocr.json`),
      JSON.stringify(text, null, 2),
    );
    assert.ok(text.join("\n").includes(expectedText), JSON.stringify(text));
    records.push({
      check: "image OCR agrees with returned accessibility state",
      image: path,
      expectedText,
      windowId: next.screenshot.windowId,
    });
    return next;
  }
  state = await pair("stable-pair");
  const primaryWindow = state.screenshot.windowId;
  const button = state.elements.find(
    (element) => element.title === "Increment",
  );
  assert.ok(button);
  await call("macos_click", {
    observationId: state.observationId,
    elementId: button.elementId,
    delivery: "background",
  });
  await until(fixtureState, (value) => value.clicks === 1);
  await call(
    "macos_observe",
    { app, includeScreenshot: true, windowId: 2147483647 },
    "wrong_window",
  );
  await call(
    "macos_observe",
    { app, includeScreenshot: true, limit: 1 },
    "observation_incomplete",
  );

  await command("secondwindow");
  await until(fixtureState, (value) => value.secondaryWindow);
  state = await stableWindows((value) => value.windows.length === 2);
  const secondary = state.windows.find(
    (window) => window.windowId !== primaryWindow,
  );
  assert.ok(secondary, JSON.stringify(state.windows));
  const secondaryPair = await pair(
    "secondary-pair",
    secondary.windowId,
    "Secondary Window 73",
  );
  assert.equal(secondaryPair.screenshot.windowId, secondary.windowId);
  await command("closesecond");
  await until(fixtureState, (value) => !value.secondaryWindow);
  await stableWindows((value) => value.windows.length === 1);
  state = await pair("primary-pair", primaryWindow);

  await call("js", {
    code: `var coherentApp = await cua.getApp(${JSON.stringify(app)});`,
  });
  const jsPair = await call("js", {
    code: "var paired = await coherentApp.getAXStateAndScreenshot({disableDiffing:true});",
  });
  assert.equal(
    jsPair.result.content.filter((item) => item.type === "image").length,
    1,
  );
  assert.ok(
    jsPair.result.content.some(
      (item) =>
        item.type === "text" && item.text.includes("Coherence ready 42"),
    ),
  );
  state = (await call("macos_observe", { app })).data as unknown as State;
  await command("animate on");
  await until(fixtureState, (value) => value.animating);
  const oldObservation = state.observationId;
  const started = Date.now();
  await call(
    "macos_observe",
    { app, includeScreenshot: true },
    "observation_changed",
  );
  assert.ok(
    Date.now() - started < 10000,
    "busy UI must fail within a bounded capture budget",
  );
  await call(
    "macos_click",
    { observationId: oldObservation, elementId: button.elementId },
    "stale_observation",
  );
  const failedPair = await call(
    "js",
    { code: "await coherentApp.getAXStateAndScreenshot();" },
    true,
  );
  assert.equal(
    failedPair.result.content.filter((item) => item.type === "image").length,
    0,
  );
  const refused = await call(
    "js",
    { code: "await coherentApp.click([50,50]);" },
    true,
  );
  assert.ok(
    JSON.stringify(refused.result.content).includes("Read fresh state"),
  );
  await call("js", { code: "await coherentApp.getAXState({emit:false});" });
  const oldCoordinates = await call(
    "js",
    { code: "await coherentApp.click([50,50]);" },
    true,
  );
  assert.ok(
    JSON.stringify(oldCoordinates.result.content).includes("fresh screenshot"),
  );
  assert.equal((await fixtureState()).clicks, 1);
  await command("animate off\nresize 760 680");
  await until(fixtureState, (value) => !value.animating);
  await stableWindows((value) => value.windows[0]?.bounds.Width === 760);
  state = await pair("resized-pair", primaryWindow);
  assert.equal(state.screenshot.bounds.width, 760);
  await call("js", {
    code: "await coherentApp.getAXStateAndScreenshot({emit:false});",
  });
  const currentButton = state.elements.find(
    (element) => element.title === "Increment",
  );
  assert.ok(currentButton?.bounds);
  const x =
    ((currentButton.bounds.x +
      currentButton.bounds.width / 2 -
      state.screenshot.bounds.x) *
      state.screenshot.pixelWidth) /
    state.screenshot.bounds.width;
  const y =
    ((currentButton.bounds.y +
      currentButton.bounds.height / 2 -
      state.screenshot.bounds.y) *
      state.screenshot.pixelHeight) /
    state.screenshot.bounds.height;
  await call("js", { code: `await coherentApp.click([${x},${y}]);` });
  await until(fixtureState, (value) => value.clicks === 2);
  const changedState = await call(
    "js",
    { code: `await coherentApp.click([${x},${y}]);` },
    true,
  );
  assert.ok(
    JSON.stringify(changedState.result.content).includes("app state changed"),
  );
  assert.equal((await fixtureState()).clicks, 2);
  await pair("final-pair", primaryWindow);
  assert.ok(
    !JSON.stringify(records).includes('"data":"iVBOR'),
    "records keep image bytes in standalone files",
  );
  passed = true;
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
