// Rust Chromium pointer integration. Native input is sent only by MCP; DOM state is read over CDP.
import assert from "node:assert/strict";
import {
  type ChildProcessWithoutNullStreams,
  execFileSync,
  spawn,
} from "node:child_process";
import { existsSync } from "node:fs";
import { chmod, mkdir, readdir, readFile, writeFile } from "node:fs/promises";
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

const root = resolve(import.meta.dir, "..");
const artifact = resolve(root, `artifacts/rust-chromium-pointer-${Date.now()}`);
const privateDirectory = resolve(artifact, "private");
const profile = resolve(privateDirectory, "chrome-profile");
const socketPath = resolve(privateDirectory, "engine.sock");
const readyPath = resolve(privateDirectory, "ready");
const stopPath = resolve(privateDirectory, "stop");
await mkdir(privateDirectory, { recursive: true, mode: 0o700 });
await chmod(privateDirectory, 0o700);

const page = `<!doctype html><meta charset="utf-8"><title>Rust Chromium Pointer</title>
<style>body{font:18px system-ui;margin:24px}#scroller{width:360px;height:180px;overflow:auto;border:2px solid #666}#content{width:1400px;height:3200px;background:linear-gradient(#def,#fed)}</style>
<h2>Rust Chromium pointer fixture</h2><div id="scroller" role="region" tabindex="0" aria-label="Rust probe scroller"><div id="content">scroll content</div></div>
<script>
const log=[]; const scroller=document.getElementById('scroller');
scroller.addEventListener('wheel',e=>{log.push({deltaX:e.deltaX,deltaY:e.deltaY,focus:document.hasFocus(),trusted:e.isTrusted});if(log.length>100)log.shift()},{capture:true});
window.__state=()=>({x:scroller.scrollLeft,y:scroller.scrollTop,log:log.slice(),focus:document.hasFocus(),vis:document.visibilityState});
window.__place=(x,y)=>{log.length=0;scroller.scrollLeft=x;scroller.scrollTop=y;return true};
</script>`;
const pagePath = resolve(artifact, "fixture.html");
await writeFile(pagePath, page);
const pageUrl = pathToFileURL(pagePath).href;

class Cdp {
  private id = 0;
  private pending = new Map<
    number,
    { resolve: (value: unknown) => void; reject: (error: Error) => void }
  >();
  private constructor(private socket: WebSocket) {
    socket.onmessage = (message) => {
      const data = JSON.parse(String(message.data));
      const waiter =
        data.id === undefined ? undefined : this.pending.get(data.id);
      if (!waiter) return;
      this.pending.delete(data.id);
      if (data.error) waiter.reject(new Error(JSON.stringify(data.error)));
      else waiter.resolve(data.result);
    };
  }
  static open(url: string) {
    return new Promise<Cdp>((resolveOpen, rejectOpen) => {
      const socket = new WebSocket(url);
      socket.onopen = () => resolveOpen(new Cdp(socket));
      socket.onerror = () =>
        rejectOpen(new Error(`CDP connect failed: ${url}`));
    });
  }
  send<T = Record<string, unknown>>(
    method: string,
    params: Record<string, unknown> = {},
  ) {
    const id = ++this.id;
    this.socket.send(JSON.stringify({ id, method, params }));
    return new Promise<T>((resolveSend, rejectSend) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        rejectSend(new Error(`CDP timeout: ${method}`));
      }, 5_000);
      this.pending.set(id, {
        resolve: (value) => {
          clearTimeout(timer);
          resolveSend(value as T);
        },
        reject: (error) => {
          clearTimeout(timer);
          rejectSend(error);
        },
      });
    });
  }
  close() {
    this.socket.close();
  }
}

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
type PageState = {
  x: number;
  y: number;
  log: { deltaX: number; deltaY: number; focus: boolean; trusted: boolean }[];
  focus: boolean;
  vis: string;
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
const hardwarePointer = (): Point => {
  const output = execFileSync(
    "xcrun",
    [
      "swift",
      "-e",
      'import CoreGraphics; let p = CGEvent(source: nil)!.location; print("\\(p.x) \\(p.y)")',
    ],
    { encoding: "utf8" },
  )
    .trim()
    .split(" ")
    .map(Number);
  return { x: output[0], y: output[1] };
};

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
  assertUserFocusKept(userFront, "Chrome process launch");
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
  assertUserFocusKept(userFront, "Chrome page window creation");

  app = spawn(resolve(root, "dist/mcu-app"), ["--engine-host"], {
    cwd: root,
    env: {
      ...processEnv(),
      MACOS_COMPUTER_USE_RUST_APP_PREVIEW: "1",
      MACOS_COMPUTER_USE_ENGINE_SOCKET: socketPath,
      MACOS_COMPUTER_USE_READY_FILE: readyPath,
      MACOS_COMPUTER_USE_STOP_FILE: stopPath,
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
