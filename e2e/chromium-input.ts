// Chromium/Electron-safe background pointer input and the ⌘-click question.
// Repeat: bun run build && lockf -t 5400 -k ~/Library/Caches/macos-computer-use/e2e-suite.lock bun e2e/chromium-input.ts
//
// Drives Chrome for Testing (Playwright's installed copy, fresh profile) and an AppKit list fixture
// only through the desktop_* MCP tools; page results are read over raw CDP Runtime.evaluate (no
// input or emulation domains). Writes artifacts/chromium-input-<timestamp>/result.json with the
// route × app type × placement × action matrix.
//
// The user keeps working while this runs: nothing is ever activated or put in full screen.
// Chrome and the fixtures start with `open -g -n`; the suite fails if the frontmost app changes.
// Foreground cases need MACOS_COMPUTER_USE_E2E_FOREGROUND=1 (they activate the targets, then restore the
// original app) and are otherwise recorded as skipped. MACOS_COMPUTER_USE_E2E_FILTER (a regex over case
// keys) runs a subset.
import assert from "node:assert/strict";

import { mkdir, readdir, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { queryWorker } from "../src/native.js";
import {
  assertUserFocusKept,
  type FrontmostApp,
  foregroundSkipReason,
  foregroundTests,
  frontmostApp,
  launchInBackground,
} from "./focus-guard.js";
import { socketPath } from "./socket-dir.js";
import { stageTestWorker } from "./test-worker.js";

const root = resolve(import.meta.dir, "..");
const stamp = new Date().toISOString().replace(/[:.]/g, "-");
const dir = resolve(root, `artifacts/chromium-input-${stamp}`);
await mkdir(dir, { recursive: true });
const socket = socketPath();
// One stable worker path for every E2E suite keeps a single Screen Recording approval.
const workerApp = await stageTestWorker(root);

const filter = process.env.MACOS_COMPUTER_USE_E2E_FILTER
  ? new RegExp(process.env.MACOS_COMPUTER_USE_E2E_FILTER)
  : undefined;

// ---------- AppKit fixture ----------
const fixtureApp = resolve(
  root,
  "build/macOS Computer Use Chromium Input Fixture.app",
);
await mkdir(`${fixtureApp}/Contents/MacOS`, { recursive: true });
await Bun.write(
  `${fixtureApp}/Contents/Info.plist`,
  `<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>dev.novnski.macos-computer-use.fixture.chromium-input</string><key>CFBundleName</key><string>Chromium Input Fixture</string><key>CFBundleExecutable</key><string>chromium-input-fixture</string><key>CFBundlePackageType</key><string>APPL</string></dict></plist>`,
);
const compile = Bun.spawn(
  [
    "xcrun",
    "swiftc",
    "-swift-version",
    "5",
    "-framework",
    "AppKit",
    "e2e/ChromiumInputFixture.swift",
    "-o",
    `${fixtureApp}/Contents/MacOS/chromium-input-fixture`,
  ],
  { cwd: root, stdout: "inherit", stderr: "inherit" },
);
assert.equal(await compile.exited, 0, "fixture compile");

type Rect = { x: number; y: number; width: number; height: number };
type FixtureState = {
  pid: number;
  frontmost: boolean;
  keyWindow: boolean;
  visible: boolean;
  activations: number;
  frame: Rect;
  selection: number[];
  presses: { command: boolean }[];
  links: { command: boolean; meaning: string }[];
  mouse: { type: number; command: boolean; clickCount: number }[];
  scroll: { x: number; y: number };
  wheel: { deltaX: number; deltaY: number; inverted: boolean }[];
  windowNumber: number;
  screens: Rect[];
  zOrder: number[];
  pointer: { x: number; y: number };
};
class Fixture {
  pid = 0;
  constructor(
    readonly path: string,
    readonly role: "target" | "cover",
  ) {}
  /** Launches without activation (shown at frame, else hidden); it never activates itself. */
  async launch(frame?: string) {
    const app = await launchInBackground(
      fixtureApp,
      [this.path, this.role, ...(frame ? [frame] : [])],
      async () => {
        const state = await this.state();
        return Array.isArray(state.screens) ? state.pid : undefined;
      },
    );
    this.pid = app.pid;
  }
  async state(): Promise<FixtureState> {
    return JSON.parse(await readFile(this.path, "utf8"));
  }
  command(text: string) {
    return Bun.write(`${this.path}.cmd`, text);
  }
  async quit() {
    if (!this.pid) return;
    await this.command("quit");
    for (let i = 0; i < 30 && alive(this.pid); i++) await Bun.sleep(100);
    if (alive(this.pid)) process.kill(this.pid, "SIGKILL");
  }
}
function alive(pid: number) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

// ---------- Chromium page ----------
const page = `<!doctype html><html><head><meta charset="utf-8"><title>Chromium Input Fixture</title>
<style>body{font:18px system-ui;margin:18px}button,a,input{font-size:20px}#list{padding:0;width:260px}#list li{list-style:none;padding:8px;border:1px solid #bbb;margin:2px}#list li.sel{background:#2a6df4;color:#fff}.box{display:inline-block;width:220px;height:56px;border:1px dashed #555;margin:6px;padding:6px}#scroller{height:120px;width:320px;overflow:auto;border:1px solid #999}</style></head>
<body><h3>Chromium input fixture</h3>
<p><button id="btn" aria-label="Probe button">Probe button</button> &nbsp; <a id="link" href="#linked" aria-label="Probe link">Probe link</a> &nbsp; <input id="text" aria-label="Probe input"></p>
<ul id="list" role="listbox" aria-label="Probe list" aria-multiselectable="true"><li id="o1" role="option" aria-label="Option 1">Option 1</li><li id="o2" role="option" aria-label="Option 2">Option 2</li><li id="o3" role="option" aria-label="Option 3">Option 3</li><li id="o4" role="option" aria-label="Option 4">Option 4</li></ul>
<div id="ctx" class="box" role="button" tabindex="0" aria-label="Context target">Context target</div><div id="dbl" class="box" role="button" tabindex="0" aria-label="Double target">Double target</div>
<div id="scroller" role="region" tabindex="0" aria-label="Probe scroller"><div style="height:3000px;width:1200px">Scroll content</div></div>
<script>
const log = [];
const owner = (el) => { for (let n = el; n; n = n.parentElement) if (n.id) return n.id; return ""; };
function rec(e) {
  log.push({ type: e.type, id: owner(e.target), button: e.button, buttons: e.buttons, meta: e.metaKey, ctrl: e.ctrlKey, shift: e.shiftKey, detail: e.detail, deltaX: e.deltaX, deltaY: e.deltaY, x: Math.round(e.clientX), y: Math.round(e.clientY), trusted: e.isTrusted, active: navigator.userActivation.isActive, focus: document.hasFocus(), vis: document.visibilityState, t: Math.round(performance.now()) });
  if (log.length > 300) log.shift();
}
for (const type of ["pointerdown", "pointerup", "mousedown", "mouseup", "click", "auxclick", "dblclick", "contextmenu", "wheel"]) addEventListener(type, rec, true);
// Never let a synthetic right-click open a native context menu (a modal tracking loop).
addEventListener("contextmenu", (e) => e.preventDefault());
let selection = ["o1"];
function paint() { for (const li of document.querySelectorAll("#list li")) { const on = selection.includes(li.id); li.classList.toggle("sel", on); li.setAttribute("aria-selected", String(on)); } }
document.getElementById("list").addEventListener("click", (e) => {
  const li = e.target.closest("li"); if (!li) return;
  if (e.metaKey || e.ctrlKey) selection = selection.includes(li.id) ? selection.filter((x) => x !== li.id) : [...selection, li.id];
  else selection = [li.id];
  paint();
});
const scroller = document.getElementById("scroller");
window.__state = () => ({ log: log.slice(), selection: selection.slice(), hash: location.hash, active: document.activeElement ? document.activeElement.id : "", scrollTop: scroller.scrollTop, scrollLeft: scroller.scrollLeft, vis: document.visibilityState, focus: document.hasFocus() });
window.__reset = () => { log.length = 0; selection = ["o1"]; paint(); if (location.hash) location.hash = ""; scroller.scrollTop = 0; scroller.scrollLeft = 0; if (document.activeElement) document.activeElement.blur(); return true; };
paint();
</script></body></html>`;
// A file page needs no network: Chrome's network service may be refused loopback connections
// inside a command sandbox (observed: ERR_ADDRESS_INVALID while curl succeeded).
const pagePath = resolve(dir, "fixture-page.html");
await Bun.write(pagePath, page);
const pageUrl = pathToFileURL(pagePath).href;

class Cdp {
  private id = 0;
  private pending = new Map<
    number,
    { resolve: (v: unknown) => void; reject: (e: Error) => void }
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
    return new Promise<Cdp>((done, failed) => {
      const socket = new WebSocket(url);
      socket.onopen = () => done(new Cdp(socket));
      socket.onerror = () => failed(new Error(`CDP connect failed: ${url}`));
    });
  }
  send<T = Record<string, unknown>>(
    method: string,
    params: Record<string, unknown> = {},
  ) {
    const id = ++this.id;
    this.socket.send(JSON.stringify({ id, method, params }));
    return new Promise<T>((done, failed) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        failed(new Error(`CDP timeout: ${method}`));
      }, 5000);
      this.pending.set(id, {
        resolve: (value) => {
          clearTimeout(timer);
          done(value as T);
        },
        reject: (error) => {
          clearTimeout(timer);
          failed(error);
        },
      });
    });
  }
  close() {
    this.socket.close();
  }
}

// ---------- MCP client ----------
let client: Client | undefined;
async function call(name: string, args: Record<string, unknown> = {}) {
  assert.ok(client);
  const result = await client.callTool({ name, arguments: args });
  const structured = result.structuredContent as
    | {
        ok: boolean;
        data?: Record<string, unknown>;
        error?: { code: string; message: string };
      }
    | undefined;
  return {
    ok: structured?.ok === true,
    data: structured?.data ?? {},
    error: structured?.error,
    content: result.content,
  };
}
async function must(name: string, args: Record<string, unknown> = {}) {
  const result = await call(name, args);
  assert.ok(result.ok, `${name}: ${JSON.stringify(result.error)}`);
  return result.data;
}
type Element = {
  elementId: string;
  role: string;
  title: string;
  value: string;
  description: string;
  actions: string[];
  bounds?: Rect;
};
type Observation = {
  observationId: string;
  elements: Element[];
  windows: {
    windowId: number;
    onScreen?: boolean;
    bounds: { X: number; Y: number; Width: number; Height: number };
  }[];
};
async function eventually<T>(
  read: () => Promise<T>,
  ok: (value: T) => boolean,
  ms = 8000,
): Promise<T | undefined> {
  const end = Date.now() + ms;
  let value: T | undefined;
  do {
    value = await read().catch(() => undefined);
    if (value !== undefined && ok(value)) return value;
    await Bun.sleep(100);
  } while (Date.now() < end);
  return undefined;
}

// ---------- matrix ----------
type AppType = "chromium" | "appkit";
type Placement = "foreground" | "background" | "occluded";
type Route = "ax" | "auto" | "pid" | "skylight" | "skylight_primer";
type Modifier = "auto" | "command" | "none";
type Action =
  | "button_click"
  | "link_click"
  | "list_select"
  | "input_focus"
  | "right_click"
  | "double_click"
  | "scroll"
  | "ax_press"
  | "ax_show_menu";
type Case = {
  app: AppType;
  placement: Placement;
  route: Route;
  modifier: Modifier;
  action: Action;
  asserted: boolean;
  skip?: string;
};
const key = (
  c: Pick<Case, "app" | "placement" | "route" | "modifier" | "action">,
) => `${c.app}/${c.placement}/${c.route}/${c.modifier}/${c.action}`;
const chromiumPointer: Action[] = [
  "button_click",
  "link_click",
  "list_select",
  "input_focus",
  "right_click",
  "double_click",
];
const appkitPointer: Action[] = [
  "button_click",
  "link_click",
  "list_select",
  "right_click",
  "double_click",
];
const eventRoutes: Route[] = ["pid", "skylight", "skylight_primer"];
const foregroundSkip = foregroundSkipReason;
// Chrome activates itself when it shows a browser window, even when launched with `open -g -n`
// (artifacts/chromium-input-2026-10-16T13-06-48-362Z), so its visible-window column runs only
// when taking the foreground is allowed. Earlier measurements are in docs/features/chromium-input.md.
const chromiumSkip = foregroundTests
  ? undefined
  : `Chrome for Testing takes the foreground when it shows a window (measured); ${foregroundSkipReason}`;
// Rows of an explicit route or modifier measure what each route delivers (docs/features/chromium-
// input.md); the suite-wide "no test app came to the front" check is what they assert, and only
// for an app in the background (background and occluded placements). Those rows always run:
// every action on every route an agent can name (pointerRoute) may raise its app (a ⌘-click on a
// link does). Explicit-route rows with the app already in front assert nothing, so they run on
// request. The adopted policy's rows (route auto) and the AX rows always run (docs/features/
// evaluation.md, "E2E suite budget").
const routeMatrix =
  process.env.MACOS_COMPUTER_USE_E2E_ROUTE_MATRIX === "1" || Boolean(filter);
const measurementSkip =
  "measurement row (app in front, not asserted); MACOS_COMPUTER_USE_E2E_ROUTE_MATRIX=1 runs it";
function plan(): Case[] {
  const cases: Case[] = [];
  const add = (c: Omit<Case, "asserted">, asserted = false) => {
    const item = {
      ...c,
      skip:
        c.skip ??
        (c.app === "chromium" ? chromiumSkip : undefined) ??
        (asserted ||
        routeMatrix ||
        c.route === "ax" ||
        c.placement !== "foreground"
          ? undefined
          : measurementSkip),
      asserted,
    };
    if (!filter || filter.test(key(item))) cases.push(item);
  };
  for (const app of ["chromium", "appkit"] as AppType[]) {
    const actions = app === "chromium" ? chromiumPointer : appkitPointer;
    for (const placement of ["background", "foreground"] as Placement[]) {
      const skip =
        placement === "foreground" && !foregroundTests
          ? foregroundSkip
          : undefined;
      const modifiers: Modifier[] =
        placement === "foreground" ? ["none"] : ["command", "none"];
      for (const route of eventRoutes)
        for (const modifier of modifiers)
          for (const action of actions) {
            // Measured: a ⌘-click on a Chrome link opens a tab and Chrome takes the foreground.
            const raises =
              app === "chromium" &&
              modifier === "command" &&
              action === "link_click" &&
              !foregroundTests
                ? `⌘-click on a link activates Chrome (measured); ${foregroundSkipReason}`
                : undefined;
            add({
              app,
              placement,
              route,
              modifier,
              action,
              skip: skip ?? raises,
            });
          }
      add({
        app,
        placement,
        route: "ax",
        modifier: "auto",
        action: "ax_press",
        skip,
      });
      if (app === "chromium")
        add({
          app,
          placement,
          route: "ax",
          modifier: "auto",
          action: "ax_show_menu",
          skip,
        });
      // The adopted policy: these rows are asserted.
      for (const action of actions)
        add(
          { app, placement, route: "auto", modifier: "auto", action, skip },
          true,
        );
      add(
        {
          app,
          placement,
          route: "auto",
          modifier: "auto",
          action: "scroll",
          skip,
        },
        true,
      );
    }
  }
  for (const route of ["pid", "skylight_primer"] as Route[])
    for (const action of chromiumPointer)
      add({
        app: "chromium",
        placement: "occluded",
        route,
        modifier: "none",
        action,
      });
  for (const action of [...chromiumPointer, "scroll"] as Action[])
    add(
      {
        app: "chromium",
        placement: "occluded",
        route: "auto",
        modifier: "auto",
        action,
      },
      true,
    );
  return cases;
}

const labels: Record<string, string> = {
  button_click: "Probe button",
  ax_press: "Probe button",
  link_click: "Probe link",
  list_select: "Option 3",
  input_focus: "Probe input",
  right_click: "Context target",
  ax_show_menu: "Context target",
  double_click: "Double target",
  scroll: "Probe scroller",
};
const appkitLabels: Record<string, string> = {
  button_click: "Press",
  ax_press: "Press",
  link_click: "Open link",
  list_select: "Row 3",
  right_click: "Row 2",
  double_click: "Row 4",
  scroll: "Fixture scroller",
};
const preferredRoles: Record<string, string[]> = {
  button_click: ["AXButton"],
  ax_press: ["AXButton"],
  link_click: ["AXLink", "AXButton"],
  input_focus: ["AXTextField"],
  right_click: ["AXButton", "AXGroup", "AXStaticText"],
  ax_show_menu: ["AXButton", "AXGroup"],
  double_click: ["AXButton", "AXGroup", "AXStaticText"],
  scroll: ["AXGroup", "AXScrollArea"],
};
function locate(observation: Observation, label: string, action: Action) {
  const matches = observation.elements.filter(
    (item) =>
      [item.title, item.description, item.value].includes(label) &&
      item.bounds &&
      item.bounds.width > 0 &&
      item.bounds.height > 0,
  );
  const preferred = preferredRoles[action] ?? [];
  return (
    matches.find((item) => preferred.includes(item.role)) ??
    matches.find((item) => item.role !== "AXStaticText") ??
    matches[0]
  );
}

let chromePid = 0;
let pageCdp: Cdp | undefined;
let browserCdp: Cdp | undefined;
const target = new Fixture(resolve(dir, "appkit-target.json"), "target");
const cover = new Fixture(resolve(dir, "cover.json"), "cover");
const records: Record<string, unknown>[] = [];
const rows: Record<string, unknown>[] = [];
const screenshots: string[] = [];
const interference: Record<string, unknown>[] = [];
let outcome = "failed";
let failure: string | undefined;
let capability: unknown;
const suiteFront: Record<string, unknown> = {};
// Read from LaunchServices before anything starts; nothing here may take it from the user.
const originalFront: FrontmostApp = frontmostApp();
suiteFront.before = originalFront;
try {
  // ---- MCP server with the staged build worker, before anything is launched ----
  const env = Object.fromEntries(
    Object.entries({
      ...process.env,
      MACOS_COMPUTER_USE_APP_PATH: workerApp,
      MACOS_COMPUTER_USE_SOCKET_PATH: socket,
      MACOS_COMPUTER_USE_WORKER_MODE: "daemon",
    }).filter((entry): entry is [string, string] => entry[1] !== undefined),
  );
  client = new Client({ name: "chromium-input-e2e", version: "0.1.0" });
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: [resolve(root, "dist/server.js")],
      env,
      stderr: "pipe",
    }),
  );
  const permissions = await must("macos_permissions");
  capability = permissions.pointerInput;
  records.push({ permissions, foregroundTests });
  if (permissions.accessibility !== true) {
    outcome = "blocked";
    throw new Error(
      "Accessibility permission missing: UI verification blocked",
    );
  }
  assert.ok(capability, "macos_permissions reports pointerInput capability");
  // ---- fixtures and Chrome for Testing, all launched hidden or without activation ----
  // The cover instance starts hidden and reports the displays and the pointer location.
  await cover.launch();
  // Background-only runs need a spare display. Explicit foreground runs (including the VM
  // harness) may use its single display; otherwise the entire matrix was silently blocked.
  const placement = await cover.state();
  const inside = (screen: Rect, point: { x: number; y: number }) =>
    point.x >= screen.x &&
    point.x < screen.x + screen.width &&
    point.y >= screen.y &&
    point.y < screen.y + screen.height;
  const stage = placement.screens
    .filter((screen) => foregroundTests || !inside(screen, placement.pointer))
    .filter((screen) => screen.width >= 1360 && screen.height >= 840)
    .sort((a, b) => b.width * b.height - a.width * a.height)[0];
  records.push({
    screens: placement.screens,
    pointer: placement.pointer,
    stage,
  });
  if (!stage) {
    outcome = "blocked";
    throw new Error(
      foregroundTests
        ? "No display of at least 1360x840: Chromium input verification blocked"
        : "No display of at least 1360x840 without the pointer: background verification blocked (windows would appear where the user works)",
    );
  }
  const chromeAt = {
    x: Math.round(stage.x + 40),
    y: Math.round(stage.y + 60),
  };
  const targetFrame = `${Math.round(stage.x + 900)} ${Math.round(stage.y + 60)} 420 420`;
  records.push({ chromeAt, targetFrame });
  await target.launch(targetFrame);
  suiteFront.afterFixtures = assertUserFocusKept(
    originalFront,
    "fixture launch",
  );

  let pageTargetId = "";
  const evaluate = async <T>(expression: string): Promise<T> => {
    assert.ok(pageCdp);
    const result = await pageCdp.send<{
      result: { value: T };
      exceptionDetails?: unknown;
    }>("Runtime.evaluate", { expression, returnByValue: true });
    if (result.exceptionDetails)
      throw new Error(JSON.stringify(result.exceptionDetails));
    return result.result.value;
  };
  if (!chromiumSkip) {
    const cache = resolve(homedir(), "Library/Caches/ms-playwright");
    const versions = (await readdir(cache))
      .filter((name) => /^chromium-\d+$/.test(name))
      .sort((a, b) => Number(b.split("-")[1]) - Number(a.split("-")[1]));
    assert.ok(
      versions[0],
      "Chrome for Testing is not installed in Playwright's cache",
    );
    const chromeApp = resolve(
      cache,
      versions[0],
      "chrome-mac-arm64/Google Chrome for Testing.app",
    );
    // A fresh temporary profile; never the user's Chrome or profile.
    const profile = resolve(dir, "profile");
    // Native pointer input needs a real window, so Chrome cannot run headless here. Chrome
    // activates itself when it shows a startup window even after `open -g` (measured:
    // artifacts/chromium-input-2026-10-16T13-06-48-362Z), so it starts with no window, through
    // LaunchServices without activation, and the page window is created over CDP in the background.
    let devtools = "";
    let version = { webSocketDebuggerUrl: "", Browser: "" };
    const chrome = await launchInBackground(
      chromeApp,
      [
        `--user-data-dir=${profile}`,
        "--no-first-run",
        "--no-default-browser-check",
        "--use-mock-keychain",
        "--password-store=basic",
        "--remote-debugging-port=0",
        "--no-startup-window",
      ],
      async () => {
        const port = (
          await readFile(resolve(profile, "DevToolsActivePort"), "utf8")
        ).split("\n")[0];
        if (!/^\d+$/.test(port)) return undefined;
        devtools = `http://127.0.0.1:${port}`;
        version = (await (await fetch(`${devtools}/json/version`)).json()) as {
          webSocketDebuggerUrl: string;
          Browser: string;
        };
        browserCdp ??= await Cdp.open(version.webSocketDebuggerUrl);
        const processes = await browserCdp.send<{
          processInfo: { type: string; id: number }[];
        }>("SystemInfo.getProcessInfo");
        return processes.processInfo.find((item) => item.type === "browser")
          ?.id;
      },
      20000,
    );
    chromePid = chrome.pid;
    assert.ok(browserCdp, "Chrome DevTools connection");
    suiteFront.afterChromeProcess = assertUserFocusKept(
      originalFront,
      "Chrome for Testing process launch",
    );
    const bounds = {
      left: chromeAt.x,
      top: chromeAt.y,
      width: 840,
      height: 720,
    };
    const created = await browserCdp.send<{ targetId: string }>(
      "Target.createTarget",
      { url: pageUrl, newWindow: true, background: true, ...bounds },
    );
    const { windowId } = await browserCdp.send<{ windowId: number }>(
      "Browser.getWindowForTarget",
      { targetId: created.targetId },
    );
    await browserCdp.send("Browser.setWindowBounds", { windowId, bounds });
    const pageTarget = await eventually(
      async () =>
        (
          (await (await fetch(`${devtools}/json/list`)).json()) as {
            id: string;
            type: string;
            url: string;
            webSocketDebuggerUrl: string;
          }[]
        ).find((item) => item.id === created.targetId),
      (item) => item !== undefined,
      15000,
    );
    assert.ok(pageTarget, "fixture page target");
    pageTargetId = pageTarget.id;
    pageCdp = await Cdp.open(pageTarget.webSocketDebuggerUrl);
    records.push({
      chrome: version.Browser,
      chromePid,
      executable: chromeApp,
      profile,
    });
    await eventually(
      () => evaluate<boolean>("typeof window.__state === 'function'"),
      (ready) => ready,
      15000,
    );
    // Launching must not have taken the user's foreground (throws if a test app is in front).
    await Bun.sleep(1500);
    suiteFront.afterChromeLaunch = assertUserFocusKept(
      originalFront,
      "Chrome for Testing launch",
    );
  } else records.push({ chromium: chromiumSkip });
  const testPids = () => [chromePid, target.pid, cover.pid];
  const pageTabs = async () => {
    assert.ok(browserCdp);
    const { targetInfos } = await browserCdp.send<{
      targetInfos: { targetId: string; type: string; url: string }[];
    }>("Target.getTargets");
    return targetInfos.filter((item) => item.type === "page");
  };
  const closeExtraTabs = async () => {
    assert.ok(browserCdp);
    for (const tab of await pageTabs())
      if (tab.targetId !== pageTargetId)
        await browserCdp
          .send("Target.closeTarget", { targetId: tab.targetId })
          .catch(() => {});
  };

  const ids = { chromium: String(chromePid), appkit: String(target.pid) };
  const observeApp = async (app: AppType, ready?: string) => {
    const read = async () =>
      (await must("macos_observe", {
        app: ids[app],
        depth: 30,
        limit: 2000,
      })) as unknown as Observation;
    if (!ready) return read();
    const found = await eventually(
      read,
      (state) =>
        state.elements.some((item) =>
          [item.title, item.description, item.value].includes(ready),
        ),
      20000,
    );
    if (!found)
      await Bun.write(
        resolve(dir, `unready-${app}-observation.json`),
        JSON.stringify(
          await call("macos_observe", {
            app: ids[app],
            depth: 30,
            limit: 2000,
          }),
          null,
          2,
        ),
      );
    assert.ok(found, `${app} accessibility tree exposes ${ready}`);
    return found;
  };
  const chromeWindow = chromiumSkip
    ? { X: 0, Y: 0, Width: 0, Height: 0 }
    : (await observeApp("chromium", "Probe button")).windows[0].bounds;
  records.push({ chromeWindow });
  await observeApp("appkit", "Row 3");

  // Real user input in a controlled app requires a fresh observation before the next action
  // (docs/FAILURE-CONTRACT.md). Activation fails before doing anything in that case, so observing
  // after a quiet period and asking once more is not a replay of an uncertain action.
  async function activate(app: string) {
    assert.ok(
      foregroundTests,
      "activation is gated by MACOS_COMPUTER_USE_E2E_FOREGROUND=1",
    );
    let result = await call("macos_activate_app", { app });
    if (result.error?.code === "user_intervention_requires_observation") {
      interference.push({
        at: new Date().toISOString(),
        app,
        error: result.error,
      });
      await Bun.sleep(900);
      await call("macos_observe", { app });
      result = await call("macos_activate_app", { app });
    }
    assert.ok(result.ok, `macos_activate_app: ${JSON.stringify(result.error)}`);
  }
  let covered = false;
  let previousPlacement: Placement | undefined;
  async function establish(c: Case) {
    // A foreground case intentionally activated a fixture. Restore the original app before
    // the next background case, while still failing unexpected activations during an action.
    if (
      previousPlacement === "foreground" &&
      c.placement !== "foreground" &&
      originalFront.bundleId
    ) {
      await activate(originalFront.bundleId);
      assert.ok(
        await eventually(
          async () => Number((await must("macos_permissions")).frontmostPid),
          (pid) => pid === originalFront.pid,
        ),
        "original foreground restored between placements",
      );
    }
    const coverWanted = c.placement === "occluded";
    if (coverWanted !== covered) {
      // The cover window is ordered in front of Chrome without activating its app.
      await cover.command(
        coverWanted
          ? `cover ${chromeWindow.X} ${chromeWindow.Y} ${chromeWindow.Width} ${chromeWindow.Height}`
          : "hide",
      );
      await Bun.sleep(600);
      covered = coverWanted;
    }
    const frontmost = Number((await must("macos_permissions")).frontmostPid);
    if (c.placement === "foreground") {
      if (frontmost !== Number(ids[c.app])) {
        await activate(ids[c.app]);
        assert.ok(
          await eventually(
            async () => Number((await must("macos_permissions")).frontmostPid),
            (pid) => pid === Number(ids[c.app]),
          ),
          "foreground placement",
        );
        await Bun.sleep(300);
      }
    } else
      assert.ok(
        !testPids().includes(frontmost),
        `background placement, but test process ${frontmost} is frontmost`,
      );
    previousPlacement = c.placement;
    if (c.app === "chromium" && c.placement !== "foreground")
      return {
        visibility: await evaluate<string>("document.visibilityState"),
      };
    return {};
  }
  // Wheel-direction cases start mid-document, so a wheel sent the wrong way can move and is
  // caught. From the top, a wrong-way "down" cannot move, and AppKit's scroll-bar fallback hid
  // the inverted wheel (4acd59c; docs/features/chromium-input.md, "Scroll direction").
  const scrollStart = { x: 400, y: 600 };
  /** The scroller's position in document top-left coordinates. */
  const scrollerPosition = async (app: AppType) =>
    app === "chromium"
      ? evaluate<{ x: number; y: number }>(
          "({ x: scroller.scrollLeft, y: scroller.scrollTop })",
        )
      : (await target.state()).scroll;
  /** Wheel deltas the target received, positive toward the end (down/right). */
  const wheelTowardEnd = async (app: AppType) =>
    app === "chromium"
      ? (
          await evaluate<{ type: string; deltaX: number; deltaY: number }[]>(
            "window.__state().log",
          )
        )
          .filter((item) => item.type === "wheel")
          .map((item) => ({ x: item.deltaX, y: item.deltaY }))
      : // AppKit delivers negative scrollingDelta toward the end.
        (await target.state()).wheel.map((item) => ({
          x: -item.deltaX,
          y: -item.deltaY,
        }));
  async function placeScroller(app: AppType) {
    if (app === "chromium")
      await evaluate(
        `(window.__reset(), scroller.scrollLeft = ${scrollStart.x}, scroller.scrollTop = ${scrollStart.y}, true)`,
      );
    else await target.command(`scroll ${scrollStart.x} ${scrollStart.y}`);
    assert.ok(
      await eventually(
        () => scrollerPosition(app),
        (position) =>
          Math.abs(position.x - scrollStart.x) < 1 &&
          Math.abs(position.y - scrollStart.y) < 1,
        3000,
      ),
      "scroller placed mid-document",
    );
  }
  async function reset(c: Case) {
    if (c.app === "chromium") {
      await closeExtraTabs();
      await evaluate("window.__reset()");
    } else {
      await target.command(
        `reset\nselect ${c.action === "list_select" ? "0" : "none"}`,
      );
      await eventually(
        () => target.state(),
        (state) =>
          state.presses.length === 0 &&
          state.links.length === 0 &&
          state.mouse.length === 0 &&
          JSON.stringify(state.selection) ===
            (c.action === "list_select" ? "[0]" : "[]"),
        3000,
      );
    }
    if (c.action === "scroll") await placeScroller(c.app);
  }
  type Effect = {
    received: boolean;
    meaningOk: boolean;
    commandSeen?: boolean;
    coercedToLeft?: boolean;
    userActivation?: boolean;
    detail: unknown;
  };
  async function effect(c: Case): Promise<Effect> {
    if (c.app === "chromium") {
      type Log = {
        type: string;
        id: string;
        button: number;
        deltaX?: number;
        deltaY?: number;
        meta: boolean;
        active: boolean;
        detail: number;
        focus: boolean;
        vis: string;
      };
      type PageState = {
        log: Log[];
        selection: string[];
        hash: string;
        active: string;
        scrollTop: number;
        vis: string;
        focus: boolean;
      };
      const read = async () => {
        const state = await evaluate<PageState>("window.__state()");
        return { state, tabs: (await pageTabs()).length };
      };
      const judge = ({
        state,
        tabs,
      }: {
        state: PageState;
        tabs: number;
      }): Effect => {
        const on = (type: string, id: string) =>
          state.log.filter((item) => item.type === type && item.id === id);
        const id = {
          button_click: "btn",
          ax_press: "btn",
          link_click: "link",
          list_select: "o3",
          input_focus: "text",
          right_click: "ctx",
          ax_show_menu: "ctx",
          double_click: "dbl",
          scroll: "scroller",
        }[c.action];
        const clicks = on("click", id);
        const downs = on("mousedown", id);
        const commandSeen = state.log.some(
          (item) => item.id === id && item.meta,
        );
        const activation = clicks.concat(downs).some((item) => item.active);
        const detail = {
          ...state,
          tabs,
          wheel: state.log
            .filter((item) => item.type === "wheel")
            .map(({ deltaX, deltaY }) => ({ deltaX, deltaY })),
          log: state.log.map(
            (item) =>
              `${item.type}#${item.id}:b${item.button}${item.meta ? "+meta" : ""}:d${item.detail}${item.active ? ":ua" : ""}${item.focus ? ":focus" : ""}:${item.vis}`,
          ),
        };
        const base = { commandSeen, userActivation: activation, detail };
        switch (c.action) {
          case "button_click":
          case "ax_press":
            return {
              ...base,
              received: clicks.length > 0,
              meaningOk: clicks.length === 1 && !commandSeen,
            };
          case "link_click":
            return {
              ...base,
              received: clicks.length > 0,
              meaningOk:
                clicks.length === 1 && state.hash === "#linked" && tabs === 1,
            };
          case "list_select":
            return {
              ...base,
              received: clicks.length > 0,
              meaningOk: JSON.stringify(state.selection) === '["o3"]',
            };
          case "input_focus":
            return {
              ...base,
              received: downs.length > 0,
              meaningOk: downs.length > 0 && state.active === "text",
            };
          case "right_click":
          case "ax_show_menu": {
            const menus = on("contextmenu", id);
            const coerced =
              clicks.length > 0 || downs.some((item) => item.button === 0);
            return {
              ...base,
              received:
                menus.length > 0 || downs.length > 0 || clicks.length > 0,
              meaningOk: menus.length === 1 && !coerced && !commandSeen,
              coercedToLeft: coerced,
            };
          }
          case "double_click":
            return {
              ...base,
              received: downs.length > 0,
              meaningOk: on("dblclick", id).length === 1 && !commandSeen,
            };
          // "down" from mid-document: the position and every DOM wheel delta point down.
          case "scroll":
            return {
              detail,
              received:
                detail.wheel.length > 0 || state.scrollTop !== scrollStart.y,
              meaningOk:
                state.scrollTop > scrollStart.y &&
                detail.wheel.every((item) => (item.deltaY ?? 0) >= 0),
            };
        }
      };
      const settled = await eventually(
        read,
        (value) => judge(value).meaningOk,
        1500,
      );
      await Bun.sleep(150);
      return judge(settled ?? (await read()));
    }
    const judge = (state: FixtureState): Effect => {
      const detail = {
        selection: state.selection,
        presses: state.presses,
        links: state.links,
        mouse: state.mouse,
        frontmost: state.frontmost,
        keyWindow: state.keyWindow,
      };
      const commandSeen = state.mouse.some((item) => item.command);
      switch (c.action) {
        case "button_click":
        case "ax_press":
          return {
            received: state.presses.length > 0,
            meaningOk: state.presses.length === 1 && !state.presses[0].command,
            commandSeen:
              commandSeen || state.presses.some((item) => item.command),
            detail,
          };
        case "link_click":
          return {
            received: state.links.length > 0,
            meaningOk:
              state.links.length === 1 && state.links[0].meaning === "open",
            commandSeen:
              commandSeen || state.links.some((item) => item.command),
            detail,
          };
        case "list_select":
          return {
            received: JSON.stringify(state.selection) !== "[0]",
            meaningOk: JSON.stringify(state.selection) === "[2]",
            commandSeen,
            detail,
          };
        case "right_click": {
          const rights = state.mouse.filter((item) => item.type === 3);
          return {
            received: rights.length > 0,
            meaningOk: rights.length === 1 && !rights[0].command,
            commandSeen,
            coercedToLeft: state.mouse.some((item) => item.type === 1),
            detail,
          };
        }
        case "double_click": {
          const doubles = state.mouse.filter(
            (item) => item.type === 1 && item.clickCount === 2,
          );
          return {
            received: state.mouse.some((item) => item.type === 1),
            meaningOk: doubles.length === 1 && !commandSeen,
            commandSeen,
            detail,
          };
        }
        // "down" from mid-document: the position moves down and AppKit received no wheel
        // pointing up (negative scrollingDeltaY scrolls toward the end).
        case "scroll":
          return {
            received:
              state.wheel.length > 0 || state.scroll.y !== scrollStart.y,
            meaningOk:
              state.scroll.y > scrollStart.y &&
              state.wheel.every((item) => item.deltaY <= 0),
            commandSeen,
            detail: { ...detail, scroll: state.scroll, wheel: state.wheel },
          };
        default:
          return { received: false, meaningOk: false, detail };
      }
    };
    const settled = await eventually(
      () => target.state(),
      (state) => judge(state).meaningOk,
      1500,
    );
    await Bun.sleep(150);
    return judge(settled ?? (await target.state()));
  }
  async function perform(c: Case, observation: Observation, element: Element) {
    const center = {
      x: (element.bounds?.x ?? 0) + (element.bounds?.width ?? 0) / 2,
      y: (element.bounds?.y ?? 0) + (element.bounds?.height ?? 0) / 2,
    };
    const routeArgs =
      c.route === "auto" || c.route === "ax"
        ? {}
        : { pointerRoute: c.route, backgroundModifier: c.modifier };
    const base = { observationId: observation.observationId, ...routeArgs };
    switch (c.action) {
      case "ax_press":
        return call("macos_click", {
          observationId: observation.observationId,
          elementId: element.elementId,
        });
      case "ax_show_menu":
        return call("macos_secondary_action", {
          observationId: observation.observationId,
          elementId: element.elementId,
          action: "AXShowMenu",
        });
      case "scroll":
        return call("macos_scroll", {
          observationId: observation.observationId,
          ...center,
          direction: "down",
          amount: 300,
        });
      case "right_click":
        return call("macos_click", { ...base, ...center, button: "right" });
      case "double_click":
        return call("macos_click", { ...base, ...center, count: 2 });
      default:
        return call("macos_click", { ...base, ...center });
    }
  }
  /** Windows in front of the target before the action that are behind it afterwards. */
  const overtaken = (before: number[], after: number[], windowId: number) => {
    const ahead = before.slice(0, Math.max(before.indexOf(windowId), 0));
    const mine = after.indexOf(windowId);
    if (before.indexOf(windowId) < 0 || mine < 0) return "unknown";
    return ahead.filter((id) => {
      const index = after.indexOf(id);
      return index >= 0 && index > mine;
    });
  };

  async function runOnce(c: Case) {
    const started = Date.now();
    const row: Record<string, unknown> = { key: key(c), ...c };
    try {
      Object.assign(row, await establish(c));
      await reset(c);
      const label = (c.app === "chromium" ? labels : appkitLabels)[c.action];
      const observation = await observeApp(c.app);
      const element = locate(observation, label, c.action);
      assert.ok(element, `${label} not found in ${c.app} observation`);
      row.element = { role: element.role, bounds: element.bounds };
      // kCGWindowIsOnscreen: false when the window is on a Space the display is not showing.
      row.windowOnScreen = observation.windows[0]?.onScreen;
      if (
        c.action === "ax_show_menu" &&
        !element.actions.includes("AXShowMenu")
      ) {
        row.skipped = "element does not expose AXShowMenu";
        return row;
      }
      const before = await must("macos_permissions");
      // The CG window id from the observation (NSWindow.windowNumber did not match CGWindowList).
      const windowId = observation.windows[0].windowId;
      const orderBefore = (await target.state()).zOrder;
      row.windowId = windowId;
      const activationsBefore = (await target.state()).activations;
      const actStarted = Date.now();
      const result = await perform(c, observation, element);
      row.dispatch = result.ok ? "dispatched" : result.error?.code;
      if (c.action === "scroll") row.scrollRoute = result.data?.scroll;
      if (!result.ok) row.error = result.error;
      row.pointer = result.data.pointer;
      if (result.data.selection) row.selectionRoute = result.data.selection;
      if (result.data.warning) row.warning = result.data.warning;
      Object.assign(row, await effect(c));
      // Failure inventory (docs/features/chromium-input.md, "Scroll direction"): a wheel inverted
      // by natural scrolling on one Mac and not another, per axis; a wrong-way scroll reported as
      // moved; scrolling moves the real pointer or changes focus. Each direction starts
      // mid-document with a fresh observation, an independent position readback and the sign of
      // every wheel delta the target received.
      if (c.action === "scroll" && row.meaningOk === true) {
        const directions: unknown[] = [];
        row.scrollDirections = directions;
        for (const [direction, axis, sign] of [
          ["up", "y", -1],
          ["right", "x", 1],
          ["left", "x", -1],
        ] as const) {
          await placeScroller(c.app);
          const fresh = await observeApp(c.app);
          const scrollTarget = locate(fresh, label, c.action);
          assert.ok(scrollTarget?.bounds);
          const bounds = scrollTarget.bounds;
          const dispatch = await call("macos_scroll", {
            observationId: fresh.observationId,
            x: bounds.x + bounds.width / 2,
            y: bounds.y + bounds.height / 2,
            direction,
            amount: 300,
          });
          assert.ok(dispatch.ok, JSON.stringify(dispatch.error));
          const moved = await eventually(
            () => scrollerPosition(c.app),
            (position) => (position[axis] - scrollStart[axis]) * sign > 0,
            1500,
          );
          // AppKit smooths one wheel event over about 250 ms; read once the tail has arrived.
          await Bun.sleep(400);
          const settled = await scrollerPosition(c.app);
          const wheel = await wheelTowardEnd(c.app);
          directions.push({
            direction,
            before: scrollStart[axis],
            after: settled[axis],
            scroll: dispatch.data?.scroll,
            wheel: wheel.slice(0, 4),
            wheelEvents: wheel.length,
          });
          assert.ok(
            moved !== undefined &&
              (settled[axis] - scrollStart[axis]) * sign > 0,
            `native ${direction} moves the ${c.app} scroller ${direction}`,
          );
          assert.ok(
            wheel.every((item) => item[axis] * sign >= 0),
            `every ${c.app} wheel delta points ${direction}`,
          );
          assert.notEqual(
            (dispatch.data?.scroll as { direction?: string } | undefined)
              ?.direction,
            "opposite",
            `${direction} is never reported as moved the opposite way`,
          );
        }
      }
      row.latencyMs = Date.now() - actStarted;
      const after = await must("macos_permissions");
      const targetAfter = await target.state();
      row.frontmostBefore = before.frontmostPid;
      row.frontmostAfter = after.frontmostPid;
      row.frontChanged = before.frontmostPid !== after.frontmostPid;
      row.frontTakenByTest =
        row.frontChanged === true &&
        testPids().includes(Number(after.frontmostPid)) &&
        c.placement !== "foreground";
      const userMoved =
        Number(after.secondsSinceUserPointerMove) <
        (Date.now() - actStarted) / 1000;
      row.pointerMoved = userMoved
        ? "user-moved"
        : JSON.stringify(before.hardwarePointer) !==
          JSON.stringify(after.hardwarePointer);
      if (c.app === "appkit")
        row.targetActivated = targetAfter.activations > activationsBefore;
      if (c.placement !== "foreground") {
        // The worker intentionally moves its transparent cursor panel above each target. On
        // macOS 14 it is a layer-0 window, so comparing it as a user window falsely reports a raise.
        // Exclude only the exact panel ID reported by this worker; every other window still counts.
        const cursorWindowId = Number(
          (await must("macos_feedback")).cursorWindowId,
        );
        row.cursorWindowId = cursorWindowId;
        const passed = overtaken(
          orderBefore.filter((id) => id !== cursorWindowId),
          targetAfter.zOrder.filter((id) => id !== cursorWindowId),
          windowId,
        );
        row.zOrderRaised =
          passed === "unknown" ? "unknown" : passed.length > 0 ? passed : false;
      }
      row.pass =
        result.ok &&
        row.received === true &&
        row.meaningOk === true &&
        row.frontChanged === false &&
        row.pointerMoved !== true &&
        row.targetActivated !== true &&
        (row.zOrderRaised === false ||
          row.zOrderRaised === "unknown" ||
          row.zOrderRaised === undefined);
    } catch (error) {
      row.pass = false;
      row.harnessError = error instanceof Error ? error.message : String(error);
    }
    row.elapsedMs = Date.now() - started;
    return row;
  }

  const cases = plan();
  records.push({ plannedCases: cases.length, interference });
  for (const c of cases) {
    if (c.skip) {
      rows.push({ key: key(c), ...c, skipped: c.skip });
      continue;
    }
    let row = await runOnce(c);
    // Physical user activity during a case (pointer moved, another app brought to the front, or
    // input in a controlled app reported by the intervention monitor) makes that attempt
    // inconclusive: record it and run the case once more from a fresh observation. A clean
    // failure is never retried, and a test app taking the foreground is a failure.
    const interfered =
      row.pass !== true &&
      row.frontTakenByTest !== true &&
      (row.pointerMoved === "user-moved" ||
        (row.frontChanged === true && c.placement !== "foreground") ||
        /intervention/.test(
          `${row.harnessError ?? ""} ${JSON.stringify(row.error ?? "")}`,
        ));
    if (interfered) {
      interference.push({ key: row.key, firstAttempt: row });
      await Bun.sleep(1000);
      row = { ...(await runOnce(c)), retriedAfterInterference: true };
    }
    rows.push(row);
    console.error(
      `${row.pass ? "PASS" : "----"} ${row.key} received=${row.received} meaning=${row.meaningOk} front=${row.frontChanged} ptr=${row.pointerMoved}${row.harnessError ? ` harness=${row.harnessError}` : ""}${row.error ? ` error=${JSON.stringify(row.error)}` : ""}`,
    );
    if (
      permissions.screenRecording === true &&
      c.app === "chromium" &&
      c.route === "auto" &&
      c.action === "list_select"
    ) {
      const observation = await observeApp("chromium");
      const shot = await call("macos_screenshot", {
        app: ids.chromium,
        windowId: observation.windows[0].windowId,
      });
      const image = shot.content.find((item) => item.type === "image");
      if (image && image.type === "image") {
        const file = resolve(dir, `chromium-${c.placement}.png`);
        await Bun.write(file, Buffer.from(image.data, "base64"));
        screenshots.push(file);
      } else records.push({ screenshot: c.placement, error: shot.error });
    }
  }
  if (foregroundTests && originalFront.bundleId)
    await activate(originalFront.bundleId);
  const asserted = rows.filter((row) => row.asserted === true && !row.skipped);
  const failedAsserted = asserted.filter((row) => row.pass !== true);
  records.push({
    asserted: asserted.length,
    assertedPassed: asserted.length - failedAsserted.length,
  });
  assert.ok(asserted.length > 0 || filter, "adopted-policy rows ran");
  assert.equal(
    failedAsserted.length,
    0,
    `adopted policy failed: ${failedAsserted.map((row) => row.key).join(", ")}`,
  );
  assert.ok(
    !rows.some((row) => row.frontTakenByTest === true),
    `a pointer action brought a test app to the front: ${rows
      .filter((row) => row.frontTakenByTest === true)
      .map((row) => row.key)
      .join(", ")}`,
  );
  // Throws when a test app holds the foreground; the user switching apps is reported.
  suiteFront.after = assertUserFocusKept(originalFront, "suite end");
  outcome = "passed";
} catch (error) {
  failure =
    error instanceof Error ? (error.stack ?? error.message) : String(error);
  console.error(failure);
  process.exitCode = outcome === "blocked" ? 2 : 1;
} finally {
  await browserCdp?.send("Browser.close").catch(() => {});
  pageCdp?.close();
  browserCdp?.close();
  for (let i = 0; i < 50 && chromePid && alive(chromePid); i++)
    await Bun.sleep(100);
  if (chromePid && alive(chromePid)) process.kill(chromePid, "SIGKILL");
  await target.quit().catch(() => {});
  await cover.quit().catch(() => {});
  await client?.close().catch(() => {});
  await queryWorker("shutdown_if_idle", socket).catch(() => {});
  const summary: Record<
    string,
    { pass: number; total: number; skipped: number }
  > = {};
  for (const row of rows) {
    const group = `${row.app}/${row.placement}/${row.route}/${row.modifier}`;
    summary[group] ??= { pass: 0, total: 0, skipped: 0 };
    if (row.skipped) summary[group].skipped += 1;
    else summary[group].total += 1;
    if (row.pass === true) summary[group].pass += 1;
  }
  const matrix = rows.map((row) => ({
    key: row.key,
    asserted: row.asserted,
    pass: row.pass,
    skipped: row.skipped,
    dispatch: row.dispatch,
    received: row.received,
    meaningOk: row.meaningOk,
    commandSeen: row.commandSeen,
    coercedToLeft: row.coercedToLeft,
    userActivation: row.userActivation,
    frontChanged: row.frontChanged,
    frontTakenByTest: row.frontTakenByTest,
    targetActivated: row.targetActivated,
    zOrderRaised: row.zOrderRaised,
    pointerMoved: row.pointerMoved,
    visibility: row.visibility,
    windowOnScreen: row.windowOnScreen,
    retriedAfterInterference: row.retriedAfterInterference,
  }));
  await Bun.write(
    resolve(dir, "result.json"),
    JSON.stringify(
      {
        outcome,
        failure,
        observedAt: new Date().toISOString(),
        machine: "macOS 27.0.1 (26A434), Apple M3 Max, two displays",
        foregroundTests,
        frontmost: suiteFront,
        capability,
        summary,
        matrix,
        records,
        screenshots,
        rows,
      },
      null,
      2,
    ),
  );
  console.log(
    JSON.stringify({
      outcome,
      artifact: dir,
      rows: rows.length,
      skipped: rows.filter((row) => row.skipped).length,
      passed: rows.filter((row) => row.pass === true).length,
    }),
  );
}
