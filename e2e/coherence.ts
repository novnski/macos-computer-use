// Repeat: bun run build && bun e2e/coherence.ts
// Real MCP, AppKit windows, ScreenCaptureKit pixels, AX notifications and Vision OCR.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { socketPath } from "./socket-dir.js";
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
// An isolated daemon on this run's private socket.
process.env.MACOS_COMPUTER_USE_SOCKET_PATH = socketPath();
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
    sheet?: boolean;
    sheetFilling?: boolean;
    sheetReads?: number;
    opened?: string[];
    frontmost?: boolean;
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
let aliasPid = 0;
const aliasApp = resolve(root, "build/MCU Alias Fixture.app");
let passed = false;
/** Ends the alias copy, only while that pid is still the copy. */
function stopAlias() {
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
  // Every tool resolves the names macos_start_app accepts: a copy of the fixture whose bundle file
  // name, CFBundleName and CFBundleDisplayName all differ (docs/features/tool-loop.md, section 4).
  await mkdir(resolve(aliasApp, "Contents/MacOS"), { recursive: true });
  await writeFile(
    resolve(aliasApp, "Contents/Info.plist"),
    `<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>dev.novnski.macos-computer-use.fixture-alias</string><key>CFBundleName</key><string>MCU Alias Name</string><key>CFBundleDisplayName</key><string>MCU Alias Display</string><key>CFBundleExecutable</key><string>macos-computer-use-fixture</string><key>CFBundlePackageType</key><string>APPL</string></dict></plist>`,
  );
  await writeFile(
    resolve(aliasApp, "Contents/MacOS/macos-computer-use-fixture"),
    await readFile(
      resolve(fixtureApp, "Contents/MacOS/macos-computer-use-fixture"),
    ),
    { mode: 0o755 },
  );
  const aliasStatePath = resolve(dir, "alias-fixture.json");
  execFileSync("open", ["-g", "-n", aliasApp, "--args", aliasStatePath]);
  aliasPid = (
    await until(
      async () =>
        JSON.parse(await readFile(aliasStatePath, "utf8").catch(() => "{}")),
      (value) => value.pid > 0,
    )
  ).pid;
  const aliases: Record<string, unknown> = {};
  for (const name of [
    "MCU Alias Fixture",
    "mcu alias name",
    "MCU Alias Display",
  ]) {
    const reply = await call("macos_observe", { app: name, limit: 5 });
    const observed = reply.data.app as { pid: number; name: string };
    assert.equal(observed.pid, aliasPid, `${name} resolves to the alias copy`);
    aliases[name] = observed.name;
  }
  const aliasCell = await call("js", {
    code: 'var aliasApp = await cua.getApp("MCU Alias Fixture"); nodeRepl.write("alias-ok");',
  });
  assert.ok(JSON.stringify(aliasCell.result.content).includes("alias-ok"));
  records.push({ check: "app names", aliases });
  stopAlias();
  // Safari lives in the App cryptex on macOS 13+, and /Applications/Safari.app links there: listed
  // once, found by name, and an app that is installed but not running says how to start it.
  const listed = (await call("macos_list_apps", {})).data.apps as {
    bundleId: string;
    isRunning: boolean;
  }[];
  const safari = listed.filter((item) => item.bundleId === "com.apple.Safari");
  assert.ok(safari.length <= 1, JSON.stringify(safari));
  if (safari.length === 1 && !safari[0].isRunning) {
    const notRunning = await call(
      "macos_observe",
      { app: "Safari" },
      "app_not_running",
    );
    const message = (
      notRunning.result.structuredContent as {
        error?: { message?: string };
      }
    )?.error?.message;
    assert.ok(
      message?.includes("is installed") && message.includes("macos_start_app"),
      String(message),
    );
  }
  // macos_start_app open: the running fixture receives the file as from Finder, without being
  // activated; a missing file opens nothing (docs/features/tool-loop.md, section 11f).
  const document = resolve(dir, "opened-document.txt");
  await writeFile(document, "opened by macos_start_app");
  const launched = await call("macos_start_app", {
    app: fixtureApp,
    open: [document],
  });
  assert.deepEqual(launched.data.opened, [document]);
  const openedState = await until(
    fixtureState,
    (value) => value.opened?.includes(document) === true,
  );
  assert.equal(openedState.frontmost, false);
  await call(
    "macos_start_app",
    { app: fixtureApp, open: [resolve(dir, "missing.txt")] },
    "file_not_found",
  );
  // A file:// URL opens like its path; other URLs and relative paths are refused by entry.
  const byURL = await call("macos_start_app", {
    app: fixtureApp,
    open: [pathToFileURL(document).href],
  });
  assert.deepEqual(byURL.data.opened, [document]);
  for (const [entry, pattern] of [
    // A web page opens only in an app that opens web pages (the fixture does not).
    [
      "https://example.com/",
      /open\[1\] is a web page and .* does not open web pages/,
    ],
    ["ftp://example.com/", /open\[1\] is a ftp: URL/],
    ["notes/relative.txt", /open\[1\] is a relative path/],
    // System Settings links open only in System Settings (not run here: it would open a window).
    [
      "x-apple.systempreferences:com.apple.LoginItems-Settings.extension",
      /open\[1\] is a x-apple\.systempreferences: link, which opens in com\.apple\.systempreferences/,
    ],
  ] as const) {
    const refused = await call(
      "macos_start_app",
      { app: fixtureApp, open: [document, entry] },
      "invalid_input",
    );
    const text = (
      refused.result.structuredContent as { error?: { message?: string } }
    )?.error?.message;
    assert.match(String(text), pattern);
  }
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
  // A tree cut by limit is cut at the same place in both reads: the paired read is returned,
  // marked truncated, and the window is also scanned for secure fields
  // (docs/features/tool-loop.md, section 5).
  const limited = await call("macos_observe", {
    app,
    includeScreenshot: true,
    limit: 1,
  });
  const limitedShot = limited.data.screenshot as
    | { redaction?: { source?: string } }
    | undefined;
  assert.equal(limited.data.truncated, true);
  assert.equal(
    limited.result.content.filter((item) => item.type === "image").length,
    1,
  );
  assert.equal(limitedShot?.redaction?.source, "observation+scan");

  await command("secondwindow");
  await until(fixtureState, (value) => value.secondaryWindow);
  state = await stableWindows((value) => value.windows.length === 2);
  // Without windowId a screenshot takes the focused (else main) window and lists the other one
  // (docs/features/tool-loop.md, section 3).
  const shot = await call("macos_screenshot", { app });
  const shotMeta = JSON.parse(
    (
      shot.result.content.find((item) => item.type === "text") as {
        text: string;
      }
    ).text,
  ) as {
    windowId: number;
    windowChoice?: string;
    otherWindows?: { windowId: number }[];
  };
  assert.ok(
    ["focused", "main"].includes(shotMeta.windowChoice ?? ""),
    JSON.stringify(shotMeta),
  );
  assert.equal(shotMeta.otherWindows?.length, 1);
  assert.notEqual(shotMeta.otherWindows?.[0]?.windowId, shotMeta.windowId);
  assert.ok(
    state.windows.some(
      (window) => window.windowId === shotMeta.otherWindows?.[0]?.windowId,
    ),
  );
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
  // Only a status text value changes (100 times a second): the pair is accepted on its layout,
  // and the result names the element whose value moved (docs/features/tool-loop.md, section 11q).
  await command("animate on");
  await until(fixtureState, (value) => value.animating);
  const volatilePair = await call("macos_observe", {
    app,
    includeScreenshot: true,
  });
  const volatileCoherence = volatilePair.data.coherence as
    | { mode?: string; volatile?: string[] }
    | undefined;
  assert.equal(volatileCoherence?.mode, "validated_layout");
  assert.ok((volatileCoherence?.volatile ?? []).length >= 1);
  assert.equal(
    volatilePair.result.content.filter((item) => item.type === "image").length,
    1,
  );
  await command("animate off");
  await until(fixtureState, (value) => !value.animating);
  // A UI that settles during the read (the title animates for 0.6 s, then stops): the paired
  // read waits for accessibility to go quiet and reads again (section 11ad).
  await command("animate title");
  await until(fixtureState, (value) => value.animating);
  const stopping = Bun.sleep(600).then(() => command("animate off"));
  const settledPair = await call("macos_observe", {
    app,
    includeScreenshot: true,
  });
  await stopping;
  await until(fixtureState, (value) => !value.animating);
  assert.equal(
    settledPair.result.content.filter((item) => item.type === "image").length,
    1,
    JSON.stringify(settledPair.data.screenshotSkipped),
  );
  assert.ok(
    Number(settledPair.data.captureAttempts ?? 1) >= 2,
    `captureAttempts ${settledPair.data.captureAttempts}`,
  );
  // A sheet that keeps filling in (an open panel populating; Notes' Attach File…, round 3,
  // 3a7c8361): the paired read waits for it to settle and retries (docs/features/tool-loop.md,
  // section 12e). The fill stops once the read's first attempt has read the sheet before and
  // after its capture (the fixture counts the reads), so no clock decides.
  await command("sheet");
  const filling = await until(
    fixtureState,
    (value) => value.sheetFilling === true,
  );
  const pendingPair = call("macos_observe", {
    app,
    includeScreenshot: true,
  });
  await until(
    fixtureState,
    (value) => (value.sheetReads ?? 0) >= (filling.sheetReads ?? 0) + 2,
  );
  await command("stopfill");
  const sheetPair = await pendingPair;
  assert.equal(
    sheetPair.result.content.filter((item) => item.type === "image").length,
    1,
    JSON.stringify(sheetPair.data.screenshotSkipped),
  );
  assert.ok(
    Number(sheetPair.data.captureAttempts ?? 1) >= 2,
    `captureAttempts ${sheetPair.data.captureAttempts}`,
  );
  await command("closesheet");
  await until(fixtureState, (value) => !value.sheet);
  // The window title changes as well: structure moved, so no pair is returned.
  state = (await call("macos_observe", { app })).data as unknown as State;
  await command("animate title");
  await until(fixtureState, (value) => value.animating);
  const oldObservation = state.observationId;
  const started = Date.now();
  // The image cannot be paired while the UI animates: the tree comes back alone, marked, and
  // with no image (docs/features/tool-loop.md, section 11p).
  const unpaired = await call("macos_observe", {
    app,
    includeScreenshot: true,
  });
  assert.equal(
    (unpaired.data.screenshotSkipped as { code?: string } | undefined)?.code,
    "observation_changed",
  );
  assert.equal(
    unpaired.result.content.filter((item) => item.type === "image").length,
    0,
  );
  assert.ok(
    Date.now() - started < 10000,
    "busy UI must answer within a bounded capture budget",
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
  // Coordinates from the earlier image are refused after the failed capture; element actions,
  // which read state first, still run (docs/features/tool-loop.md, section 2a).
  const refused = await call(
    "js",
    { code: "await coherentApp.click([50,50]);" },
    true,
  );
  assert.ok(
    JSON.stringify(refused.result.content).includes("fresh screenshot"),
  );
  await call("js", {
    code: String.raw`var incrementIndex = Number((await coherentApp.getAXState({emit:false, disableDiffing:true})).split("\n").find((line) => /\] AXButton "Increment"/.test(line)).match(/\[(\d+)\]/)[1]); await coherentApp.click(incrementIndex);`,
  });
  await until(fixtureState, (value) => value.clicks === 2);
  const oldCoordinates = await call(
    "js",
    { code: "await coherentApp.click([50,50]);" },
    true,
  );
  assert.ok(
    JSON.stringify(oldCoordinates.result.content).includes("fresh screenshot"),
  );
  assert.equal((await fixtureState()).clicks, 2);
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
  await until(fixtureState, (value) => value.clicks === 3);
  const changedState = await call(
    "js",
    { code: `await coherentApp.click([${x},${y}]);` },
    true,
  );
  assert.ok(
    JSON.stringify(changedState.result.content).includes("app state changed"),
  );
  assert.equal((await fixtureState()).clicks, 3);
  // With no input since the screenshot only the layout counts: a status line that keeps changing
  // by itself leaves the image's coordinates usable (docs/features/tool-loop.md, section 11ac).
  await call("js", {
    code: "await coherentApp.getAXStateAndScreenshot({emit:false});",
  });
  await command("animate on");
  await until(fixtureState, (value) => value.animating === true);
  await Bun.sleep(150);
  await call("js", { code: `await coherentApp.click([${x},${y}]);` });
  await until(fixtureState, (value) => value.clicks === 4);
  await command("animate off");
  await until(fixtureState, (value) => !value.animating);
  // A window screenshot's captureId authorizes one action at x/y in that image's pixels, and
  // returns no next observation (docs/features/tool-loop.md, section 10).
  const before = (await call("macos_observe", { app }))
    .data as unknown as State;
  const increment = before.elements.find(
    (element) => element.title === "Increment",
  );
  assert.ok(increment?.bounds);
  const screenshot = async () => {
    const reply = await call("macos_screenshot", {
      app,
      windowId: primaryWindow,
      image: { scale: 0.5 },
    });
    return JSON.parse(
      (
        reply.result.content.find((item) => item.type === "text") as {
          text: string;
        }
      ).text,
    ) as {
      captureId: string;
      pixelWidth: number;
      pixelHeight: number;
      bounds: { x: number; y: number; width: number; height: number };
    };
  };
  const capture = await screenshot();
  const pixel = {
    x:
      ((increment.bounds.x + increment.bounds.width / 2 - capture.bounds.x) *
        capture.pixelWidth) /
      capture.bounds.width,
    y:
      ((increment.bounds.y + increment.bounds.height / 2 - capture.bounds.y) *
        capture.pixelHeight) /
      capture.bounds.height,
  };
  const pixelClick = await call("macos_click", {
    observationId: capture.captureId,
    ...pixel,
  });
  assert.equal(pixelClick.data.observationId, undefined);
  assert.match(String(pixelClick.data.message), /screenshot/);
  await until(fixtureState, (value) => value.clicks === 5);
  await call(
    "macos_click",
    { observationId: capture.captureId, ...pixel },
    "stale_observation",
  );
  const outside = await screenshot();
  await call(
    "macos_click",
    { observationId: outside.captureId, x: outside.pixelWidth + 50, y: 10 },
    "outside_app_window",
  );
  const batched = await call(
    "macos_batch",
    {
      app,
      observationId: outside.captureId,
      steps: [{ type: "click", ...pixel }],
    },
    true,
  );
  assert.ok(JSON.stringify(batched.result.content).includes("invalid_batch"));
  await Bun.sleep(300);
  assert.equal((await fixtureState()).clicks, 5);
  records.push({ check: "screenshot observation", capture, pixel });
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
