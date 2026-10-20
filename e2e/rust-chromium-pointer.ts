// Rust Chromium pointer integration. Native input is sent only by MCP; DOM state is read over CDP.
import assert from "node:assert/strict";
import {
  type ChildProcessWithoutNullStreams,
  execFileSync,
  spawn,
} from "node:child_process";
import { existsSync } from "node:fs";
import {
  chmod,
  mkdir,
  readdir,
  readFile,
  rename,
  writeFile,
} from "node:fs/promises";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import {
  assertUserFocusKept,
  type BackgroundApp,
  frontmostApp,
  launchInBackground,
} from "./focus-guard.js";
import {
  RustCdp as Cdp,
  readHardwarePointer as hardwarePointer,
} from "./rust-cdp.js";

const root = resolve(import.meta.dir, "..");
const artifact = resolve(root, `artifacts/rust-chromium-pointer-${Date.now()}`);
const privateDirectory = resolve(artifact, "private");
const profile = resolve(privateDirectory, "chrome-profile");
const socketPath = resolve(privateDirectory, "engine.sock");
const readyPath = resolve(privateDirectory, "ready");
const stopPath = resolve(privateDirectory, "stop");
const operatorPath = resolve(privateDirectory, "operator.json");
const operatorTemp = resolve(privateDirectory, "operator.tmp");
const policyPath = resolve(privateDirectory, "foreground-policy.json");
await mkdir(privateDirectory, { recursive: true, mode: 0o700 });
await chmod(privateDirectory, 0o700);

await writeFile(
  policyPath,
  `${JSON.stringify({ mode: "never", idleSeconds: 30 })}\n`,
  { mode: 0o600 },
);
const page = `<!doctype html><meta charset="utf-8"><title>Rust Chromium Pointer</title>
<style>body{font:18px system-ui;margin:24px}#scroller{width:360px;height:180px;overflow:auto;border:2px solid #666}#content{width:1400px;height:3200px;background:linear-gradient(#def,#fed)}#drag{width:360px;height:180px;border:2px dashed #639;margin-top:16px;user-select:none}</style>
<h2>Rust Chromium pointer fixture</h2><div id="scroller" role="region" tabindex="0" aria-label="Rust probe scroller"><div id="content">scroll content</div></div><div id="drag" role="button" tabindex="0" aria-label="Rust drag target">drag target</div>
<script>
const log=[]; const scroller=document.getElementById('scroller'); const drag=document.getElementById('drag');
const rec=e=>{log.push({type:e.type,deltaX:e.deltaX||0,deltaY:e.deltaY||0,x:e.clientX,y:e.clientY,button:e.button,buttons:e.buttons,focus:document.hasFocus(),trusted:e.isTrusted});if(log.length>300)log.shift()};
for(const type of ['wheel','pointerdown','pointermove','pointerup','mousedown','mousemove','mouseup'])addEventListener(type,rec,true);
window.__state=()=>({x:scroller.scrollLeft,y:scroller.scrollTop,log:log.slice(),focus:document.hasFocus(),vis:document.visibilityState,dragRect:drag.getBoundingClientRect().toJSON()});
window.__place=(x,y)=>{log.length=0;scroller.scrollLeft=x;scroller.scrollTop=y;return true};
window.__clear=()=>{log.length=0;return true};
</script>`;
const pagePath = resolve(artifact, "fixture.html");
await writeFile(pagePath, page);
const pageUrl = pathToFileURL(pagePath).href;

type Point = { x: number; y: number };
type Observation = {
  observationId: string;
  elements: {
    id: string;
    role?: string;
    title?: string;
    description?: string;
    frame?: { x: number; y: number; width: number; height: number };
  }[];
};
type ScrollResult = {
  pointerRoute?: {
    route: string;
    appKind: string;
    hardwarePointerMoved: boolean;
  };
  scroll?: { effectDirection?: string; route?: string };
};
type DragResult = {
  pointerRoute?: {
    route: string;
    pointerRestored?: boolean;
    buttonReleased?: boolean;
  };
  foregroundLease?: {
    restored: boolean;
    previousPid?: number;
    keyWindowRestored?: boolean;
  };
  drag?: { dispatchedPoints: number; buttonReleased: boolean };
};
type PageState = {
  x: number;
  y: number;
  log: {
    type: string;
    deltaX: number;
    deltaY: number;
    x: number;
    y: number;
    button: number;
    buttons: number;
    focus: boolean;
    trusted: boolean;
  }[];
  focus: boolean;
  vis: string;
  dragRect: { x: number; y: number; width: number; height: number };
};
const processEnv = () =>
  Object.fromEntries(
    Object.entries(process.env).filter(
      (entry): entry is [string, string] => entry[1] !== undefined,
    ),
  );
async function eventually<T>(
  read: () => Promise<T>,
  test: (value: T) => boolean,
  label: string,
  timeoutMs = 15_000,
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
const resultText = (result: { content: { type: string; text?: string }[] }) =>
  result.content.find((item) => item.type === "text")?.text ?? "";
const childExit = (child: ChildProcessWithoutNullStreams) =>
  new Promise<number | null>((resolveExit) =>
    child.once("exit", (code) => resolveExit(code)),
  );
const userFront = frontmostApp();
let chrome: BackgroundApp | undefined;
let app: ChildProcessWithoutNullStreams | undefined;
let browserCdp: Cdp | undefined;
let pageCdp: Cdp | undefined;
let appStderr = "";
let serverStderr = "";
let hostExit: number | null = null;
let chromePid = 0;
const client = new Client({ name: "rust-chromium-pointer", version: "1" });
const transport = new StdioClientTransport({
  command: resolve(root, "dist/mcu-server"),
  env: {
    ...processEnv(),
    MACOS_COMPUTER_USE_RUST_CONNECTED_SERVER: "1",
    MACOS_COMPUTER_USE_ENGINE_SOCKET: socketPath,
    MACOS_COMPUTER_USE_ENGINE_SESSION_ID: "rust-chromium-pointer",
    MACOS_COMPUTER_USE_LOG_STDERR: "0",
  },
  stderr: "pipe",
});
const records: Record<string, unknown>[] = [];
try {
  const cache = resolve(homedir(), "Library/Caches/ms-playwright");
  const version = (await readdir(cache))
    .filter((name) => /^chromium-\d+$/.test(name))
    .sort(
      (left, right) => Number(right.split("-")[1]) - Number(left.split("-")[1]),
    )[0];
  assert.ok(version, "Chrome for Testing is installed");
  const chromeApp = resolve(
    cache,
    version,
    "chrome-mac-arm64/Google Chrome for Testing.app",
  );
  let devtools = "";
  chrome = await launchInBackground(
    chromeApp,
    [
      `--user-data-dir=${profile}`,
      "--no-first-run",
      "--no-default-browser-check",
      "--use-mock-keychain",
      "--password-store=basic",
      "--force-renderer-accessibility",
      "--remote-debugging-port=0",
      "--no-startup-window",
    ],
    async () => {
      const port = (
        await readFile(resolve(profile, "DevToolsActivePort"), "utf8")
      ).split("\n")[0];
      if (!/^\d+$/.test(port)) return undefined;
      devtools = `http://127.0.0.1:${port}`;
      const info = (await (await fetch(`${devtools}/json/version`)).json()) as {
        webSocketDebuggerUrl: string;
      };
      browserCdp ??= await Cdp.open(info.webSocketDebuggerUrl);
      const processes = await browserCdp.send<{
        processInfo: { type: string; id: number }[];
      }>("SystemInfo.getProcessInfo");
      return processes.processInfo.find((item) => item.type === "browser")?.id;
    },
    20_000,
  );
  chromePid = chrome.pid;
  execFileSync("open", ["-b", userFront.bundleId]);
  await eventually(
    async () => frontmostApp(),
    (front) => front.pid === userFront.pid,
    "restore user after Chrome process launch",
  );
  assert.ok(browserCdp);
  const created = await browserCdp.send<{ targetId: string }>(
    "Target.createTarget",
    {
      url: pageUrl,
      newWindow: true,
      background: true,
      left: 160,
      top: 120,
      width: 900,
      height: 720,
    },
  );
  const pageTarget = await eventually(
    async () =>
      (
        (await (await fetch(`${devtools}/json/list`)).json()) as {
          id: string;
          webSocketDebuggerUrl: string;
        }[]
      ).find((item) => item.id === created.targetId),
    (item) => item !== undefined,
    "Chrome fixture page target",
  );
  assert.ok(pageTarget);
  pageCdp = await Cdp.open(pageTarget.webSocketDebuggerUrl);
  const evaluate = async <T>(expression: string): Promise<T> => {
    assert.ok(pageCdp);
    const result = await pageCdp.send<{ result: { value: T } }>(
      "Runtime.evaluate",
      {
        expression,
        returnByValue: true,
      },
    );
    return result.result.value;
  };
  await eventually(
    () => evaluate<boolean>("typeof window.__state === 'function'"),
    Boolean,
    "Chrome page ready",
  );
  await Bun.sleep(1_000);
  execFileSync("open", ["-b", userFront.bundleId]);
  await eventually(
    async () => frontmostApp(),
    (front) => front.pid === userFront.pid,
    "restore user after Chrome page window creation",
  );

  app = spawn(resolve(root, "dist/mcu-app"), ["--engine-host"], {
    cwd: root,
    env: {
      ...processEnv(),
      MACOS_COMPUTER_USE_RUST_APP_PREVIEW: "1",
      MACOS_COMPUTER_USE_ENGINE_SOCKET: socketPath,
      MACOS_COMPUTER_USE_READY_FILE: readyPath,
      MACOS_COMPUTER_USE_STOP_FILE: stopPath,
      MACOS_COMPUTER_USE_OPERATOR_CONTROL_FILE: operatorPath,
      MACOS_COMPUTER_USE_FOREGROUND_POLICY_FILE: policyPath,
      MACOS_COMPUTER_USE_LOG_STDERR: "0",
    },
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
    "Rust Chromium host readiness",
  );
  await client.connect(transport);

  const observe = async (): Promise<Observation> => {
    const response = await client.callTool(
      {
        name: "mcu_rust_observe",
        arguments: { app: String(chromePid), limit: 2_000, max_depth: 32 },
      },
      { timeout: 30_000 },
    );
    const text = resultText(response);
    assert.equal(response.isError, false, text);
    return JSON.parse(text) as Observation;
  };
  const scroller = (observation: Observation) => {
    const matches = observation.elements.filter((element) =>
      [element.title, element.description].includes("Rust probe scroller"),
    );
    const element =
      matches.find((candidate) => candidate.role === "AXGroup") ?? matches[0];
    assert.ok(element?.frame, JSON.stringify(matches));
    return element;
  };
  const pointerBefore = hardwarePointer();
  const start = { x: 400, y: 600 };
  for (const [direction, axis, sign] of [
    ["down", "y", 1],
    ["up", "y", -1],
    ["right", "x", 1],
    ["left", "x", -1],
  ] as const) {
    await evaluate(`window.__place(${start.x},${start.y})`);
    const observation = await observe();
    const element = scroller(observation);
    const response = await client.callTool(
      {
        name: "mcu_rust_scroll",
        arguments: {
          observation_id: observation.observationId,
          element_id: element.id,
          direction,
          amount: 200,
        },
      },
      { timeout: 30_000 },
    );
    const text = resultText(response);
    assert.equal(response.isError, false, text);
    const result = JSON.parse(text) as ScrollResult;
    assert.equal(result.pointerRoute?.appKind, "chromium");
    assert.equal(result.pointerRoute?.route, "skylight");
    assert.equal(result.pointerRoute?.hardwarePointerMoved, false);
    assert.notEqual(result.scroll?.effectDirection, "opposite");
    const state = await eventually(
      () => evaluate<PageState>("window.__state()"),
      (value) => (value[axis] - start[axis]) * sign > 0,
      `Chrome scroll ${direction}`,
    );
    await Bun.sleep(250);
    const settled = await evaluate<PageState>("window.__state()");
    assert.ok((settled[axis] - start[axis]) * sign > 0);
    assert.ok(
      settled.log.every((event) =>
        axis === "y" ? event.deltaY * sign >= 0 : event.deltaX * sign >= 0,
      ),
      JSON.stringify(settled.log),
    );
    assert.equal(settled.focus, false);
    const pointerAfter = hardwarePointer();
    assert.ok(
      Math.hypot(
        pointerAfter.x - pointerBefore.x,
        pointerAfter.y - pointerBefore.y,
      ) <= 1,
    );
    assertUserFocusKept(userFront, `background Chrome scroll ${direction}`);
    records.push({ direction, result, state, settled, pointerAfter });
  }

  const dragTarget = (observation: Observation) => {
    const matches = observation.elements.filter((element) =>
      [element.title, element.description].includes("Rust drag target"),
    );
    const element =
      matches.find((candidate) => candidate.role === "AXGroup") ?? matches[0];
    assert.ok(element?.frame, JSON.stringify(matches));
    return element;
  };
  const dragPath = (observation: Observation, long = false): Point[] => {
    const frame = dragTarget(observation).frame;
    assert.ok(frame);
    if (long)
      return Array.from({ length: 20 }, (_, index) => ({
        x: frame.x + 25 + (index % 2) * (frame.width - 50),
        y: frame.y + 25 + (index / 2) * 4,
      }));
    return [
      { x: frame.x + 25, y: frame.y + 25 },
      { x: frame.x + frame.width - 25, y: frame.y + 25 },
      { x: frame.x + frame.width - 25, y: frame.y + frame.height - 25 },
      { x: frame.x + 25, y: frame.y + frame.height - 25 },
      { x: frame.x + frame.width / 2, y: frame.y + frame.height / 2 },
    ];
  };
  const drag = (
    observationId: string,
    points: Point[],
    foreground: boolean,
    signal?: AbortSignal,
  ) =>
    client.callTool(
      {
        name: "mcu_rust_drag",
        arguments: {
          observation_id: observationId,
          points,
          ...(foreground ? { foreground: "lease" } : {}),
        },
      },
      { timeout: 30_000, signal },
    );
  const command = async (value: Record<string, unknown>) => {
    await writeFile(operatorTemp, `${JSON.stringify(value)}\n`);
    await rename(operatorTemp, operatorPath);
    await eventually(
      async () => existsSync(operatorPath),
      (exists) => !exists,
      "foreground policy command",
    );
  };
  await evaluate("window.__clear()");
  const dragObservation = await observe();
  const points = dragPath(dragObservation);
  const background = await drag(dragObservation.observationId, points, false);
  const backgroundText = resultText(background);
  assert.equal(background.isError, true, backgroundText);
  assert.match(backgroundText, /pointer_requires_foreground/);
  const denied = await drag(dragObservation.observationId, points, true);
  const deniedText = resultText(denied);
  assert.equal(denied.isError, true, deniedText);
  assert.match(deniedText, /foreground_blocked_by_policy/);
  await command({
    action: "set_foreground_policy",
    mode: "always",
    idle_seconds: 30,
  });
  await eventually(
    async () => {
      const result = await client.callTool(
        { name: "mcu_rust_operator_status", arguments: {} },
        { timeout: 30_000 },
      );
      return JSON.parse(resultText(result)) as {
        foregroundPolicy?: { mode?: string };
      };
    },
    (value) => value.foregroundPolicy?.mode === "always",
    "Chrome foreground policy applied",
  );
  const dragged = await drag(dragObservation.observationId, points, true);
  const draggedText = resultText(dragged);
  assert.equal(dragged.isError, false, draggedText);
  const dragResult = JSON.parse(draggedText) as DragResult;
  assert.equal(dragResult.pointerRoute?.route, "foreground_session");
  assert.equal(dragResult.pointerRoute?.pointerRestored, true);
  assert.equal(dragResult.pointerRoute?.buttonReleased, true);
  assert.equal(dragResult.foregroundLease?.previousPid, userFront.pid);
  assert.equal(dragResult.foregroundLease?.keyWindowRestored, true);
  assert.equal(dragResult.drag?.dispatchedPoints, 40);
  const dragState = await eventually(
    () => evaluate<PageState>("window.__state()"),
    (state) => state.log.some((event) => event.type === "mouseup"),
    "Chrome foreground drag up",
  );
  const downs = dragState.log.filter((event) => event.type === "mousedown");
  const moves = dragState.log.filter((event) => event.type === "mousemove");
  const ups = dragState.log.filter((event) => event.type === "mouseup");
  assert.equal(downs.length, 1);
  assert.equal(ups.length, 1);
  assert.ok(moves.length > 10);
  assert.ok(
    downs.concat(moves, ups).every((event) => event.trusted && event.focus),
  );
  assert.ok(
    Math.hypot(
      downs[0].x - (dragState.dragRect.x + 25),
      downs[0].y - (dragState.dragRect.y + 25),
    ) <= 2,
  );
  assert.ok(
    Math.hypot(
      ups[0].x - (dragState.dragRect.x + dragState.dragRect.width / 2),
      ups[0].y - (dragState.dragRect.y + dragState.dragRect.height / 2),
    ) <= 2,
  );
  assertUserFocusKept(userFront, "foreground Chrome drag restore");
  const dragPointer = hardwarePointer();
  assert.ok(
    Math.hypot(
      dragPointer.x - pointerBefore.x,
      dragPointer.y - pointerBefore.y,
    ) <= 1,
  );
  records.push({ backgroundText, deniedText, dragResult, dragState });

  await evaluate("window.__clear()");
  const cancelObservation = await observe();
  const controller = new AbortController();
  const pending = drag(
    cancelObservation.observationId,
    dragPath(cancelObservation, true),
    true,
    controller.signal,
  ).then(
    () => "unexpected success",
    (error: unknown) => String(error),
  );
  await eventually(
    () => evaluate<PageState>("window.__state()"),
    (state) => state.log.some((event) => event.type === "mousemove"),
    "Chrome cancelled drag move",
  );
  controller.abort();
  assert.match(await pending, /abort|cancel/i);
  const cancelled = await eventually(
    () => evaluate<PageState>("window.__state()"),
    (state) => state.log.some((event) => event.type === "mouseup"),
    "Chrome cancelled drag up",
  );
  assert.equal(
    cancelled.log.filter((event) => event.type === "mousedown").length,
    1,
  );
  assert.equal(
    cancelled.log.filter((event) => event.type === "mouseup").length,
    1,
  );
  await eventually(
    async () => ({ front: frontmostApp(), pointer: hardwarePointer() }),
    (value) =>
      value.front.pid === userFront.pid &&
      Math.hypot(
        value.pointer.x - pointerBefore.x,
        value.pointer.y - pointerBefore.y,
      ) <= 1,
    "cancelled Chrome drag lease restoration",
  );
  assertUserFocusKept(userFront, "cancelled Chrome drag restore");
  const cancelPointer = hardwarePointer();
  assert.ok(
    Math.hypot(
      cancelPointer.x - pointerBefore.x,
      cancelPointer.y - pointerBefore.y,
    ) <= 1,
  );
  records.push({ cancelled });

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
        () => rejectExit(new Error("Chromium pointer host did not exit")),
        5_000,
      ),
    ),
  ]);
  assert.equal(hostExit, 0);
} finally {
  await client.close().catch(() => {});
  pageCdp?.close();
  browserCdp?.close();
  if (app && app.exitCode === null) app.kill("SIGTERM");
  chrome?.kill();
  await Promise.race([
    chrome?.exited ?? Promise.resolve(),
    new Promise((resolveWait) => setTimeout(resolveWait, 5_000)),
  ]);
  if (userFront.bundleId) execFileSync("open", ["-b", userFront.bundleId]);
}

assert.equal(appStderr, "");
assert.equal(serverStderr, "");
await writeFile(
  resolve(artifact, "result.json"),
  `${JSON.stringify({ outcome: "passed", userFront, chromePid, records, hostExit }, null, 2)}\n`,
);
console.log(`rust Chromium pointer passed: ${artifact}`);
