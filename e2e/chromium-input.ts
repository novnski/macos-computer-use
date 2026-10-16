// Chromium/Electron-safe background pointer input and the ⌘-click question.
// Repeat: bun run build && lockf -t 5400 -k ~/Library/Caches/desktop-use-mcp/e2e-suite.lock bun e2e/chromium-input.ts
// Drives Chrome for Testing (Playwright's installed copy, fresh profile) and an AppKit list fixture
// only through the desktop_* MCP tools. Page results are read over raw CDP Runtime.evaluate (no
// input or emulation domains). Writes artifacts/chromium-input-<timestamp>/result.json with the
// route × app type × placement × action matrix. DESKTOP_USE_E2E_FILTER (regex over case keys)
// runs a subset; DESKTOP_USE_E2E_SKIP_SPACES=1 skips the other-Space placement.
import assert from "node:assert/strict";
import { mkdir, readdir, readFile, rm } from "node:fs/promises";

import { homedir } from "node:os";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { queryWorker } from "../src/native.js";

const root = resolve(import.meta.dir, "..");
const stamp = new Date().toISOString().replace(/[:.]/g, "-");
const dir = resolve(root, `artifacts/chromium-input-${stamp}`);
await mkdir(dir, { recursive: true });
// Unix socket paths are limited to 104 bytes; worktree paths are too long for build/.
const socketDir = resolve(
  homedir(),
  `Library/Caches/desktop-use-mcp/chromium-input-${process.pid}`,
);
const socket = resolve(socketDir, "w.sock");
const workerApp = resolve(root, "build/Desktop Use Worker.app");
const filter = process.env.DESKTOP_USE_E2E_FILTER
  ? new RegExp(process.env.DESKTOP_USE_E2E_FILTER)
  : undefined;

// ---------- AppKit fixture ----------
const fixtureBundle = resolve(
  root,
  "build/Desktop Use Chromium Input Fixture.app/Contents",
);
await mkdir(`${fixtureBundle}/MacOS`, { recursive: true });
await Bun.write(
  `${fixtureBundle}/Info.plist`,
  `<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>dev.novnski.desktop-use.fixture.chromium-input</string><key>CFBundleName</key><string>Chromium Input Fixture</string><key>CFBundleExecutable</key><string>chromium-input-fixture</string><key>CFBundlePackageType</key><string>APPL</string></dict></plist>`,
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
    `${fixtureBundle}/MacOS/chromium-input-fixture`,
  ],
  { cwd: root, stdout: "inherit", stderr: "inherit" },
);
assert.equal(await compile.exited, 0, "fixture compile");

type FixtureState = {
  pid: number;
  frontmost: boolean;
  keyWindow: boolean;
  activations: number;
  fullScreen: boolean;
  frame: { x: number; y: number; width: number; height: number };
  selection: number[];
  presses: { command: boolean }[];
  links: { command: boolean; meaning: string }[];
  mouse: { type: number; command: boolean; clickCount: number }[];
  windowNumber: number;
  screens: { x: number; y: number; width: number; height: number }[];
  zOrder: number[];
};
class Fixture {
  process: ReturnType<typeof Bun.spawn>;
  constructor(readonly path: string) {
    this.process = Bun.spawn(
      [`${fixtureBundle}/MacOS/chromium-input-fixture`, path],
      { cwd: root, stdout: "ignore", stderr: "ignore" },
    );
  }
  async state(): Promise<FixtureState> {
    const file = Bun.file(this.path);
    return (await file.exists())
      ? await file.json().catch(() => ({}) as FixtureState)
      : ({} as FixtureState);
  }
  command(text: string) {
    return Bun.write(`${this.path}.cmd`, text);
  }
  get pid() {
    return this.process.pid;
  }
}

// ---------- Chromium page ----------
const page = `<!doctype html><html><head><meta charset="utf-8"><title>Chromium Input Fixture</title>
<style>body{font:18px system-ui;margin:18px}button,a,input{font-size:20px}#list{padding:0;width:260px}#list li{list-style:none;padding:8px;border:1px solid #bbb;margin:2px}#list li.sel{background:#2a6df4;color:#fff}.box{display:inline-block;width:220px;height:56px;border:1px dashed #555;margin:6px;padding:6px}#scroller{height:120px;width:320px;overflow:auto;border:1px solid #999}</style></head>
<body><h3>Chromium input fixture</h3>
<p><button id="btn" aria-label="Probe button">Probe button</button> &nbsp; <a id="link" href="#linked" aria-label="Probe link">Probe link</a> &nbsp; <input id="text" aria-label="Probe input"></p>
<ul id="list" role="listbox" aria-label="Probe list" aria-multiselectable="true"><li id="o1" role="option" aria-label="Option 1">Option 1</li><li id="o2" role="option" aria-label="Option 2">Option 2</li><li id="o3" role="option" aria-label="Option 3">Option 3</li><li id="o4" role="option" aria-label="Option 4">Option 4</li></ul>
<div id="ctx" class="box" role="button" tabindex="0" aria-label="Context target">Context target</div><div id="dbl" class="box" role="button" tabindex="0" aria-label="Double target">Double target</div>
<div id="scroller" role="region" tabindex="0" aria-label="Probe scroller"><div style="height:3000px">Scroll content</div></div>
<script>
const log = [];
const owner = (el) => { for (let n = el; n; n = n.parentElement) if (n.id) return n.id; return ""; };
function rec(e) {
  log.push({ type: e.type, id: owner(e.target), button: e.button, buttons: e.buttons, meta: e.metaKey, ctrl: e.ctrlKey, shift: e.shiftKey, detail: e.detail, x: Math.round(e.clientX), y: Math.round(e.clientY), trusted: e.isTrusted, active: navigator.userActivation.isActive, focus: document.hasFocus(), vis: document.visibilityState, t: Math.round(performance.now()) });
  if (log.length > 300) log.shift();
}
for (const type of ["pointerdown", "pointerup", "mousedown", "mouseup", "click", "auxclick", "dblclick", "contextmenu"]) addEventListener(type, rec, true);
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
window.__state = () => ({ log: log.slice(), selection: selection.slice(), hash: location.hash, active: document.activeElement ? document.activeElement.id : "", scrollTop: scroller.scrollTop, vis: document.visibilityState, focus: document.hasFocus() });
window.__reset = () => { log.length = 0; selection = ["o1"]; paint(); if (location.hash) location.hash = ""; scroller.scrollTop = 0; if (document.activeElement) document.activeElement.blur(); return true; };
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
const records: Record<string, unknown>[] = [];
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
  bounds?: { x: number; y: number; width: number; height: number };
};
type Observation = {
  observationId: string;
  elements: Element[];
  windows: {
    windowId: number;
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
type Placement = "foreground" | "background" | "occluded" | "other_space";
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
};
const key = (c: Case) =>
  `${c.app}/${c.placement}/${c.route}/${c.modifier}/${c.action}`;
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
function plan(): Case[] {
  const cases: Case[] = [];
  const add = (c: Omit<Case, "asserted">, asserted = false) => {
    const item = { ...c, asserted };
    if (!filter || filter.test(key(item))) cases.push(item);
  };
  for (const app of ["chromium", "appkit"] as AppType[]) {
    const actions = app === "chromium" ? chromiumPointer : appkitPointer;
    for (const placement of ["foreground", "background"] as Placement[]) {
      const modifiers: Modifier[] =
        placement === "foreground" ? ["none"] : ["command", "none"];
      for (const route of eventRoutes)
        for (const modifier of modifiers)
          for (const action of actions)
            add({ app, placement, route, modifier, action });
      add({
        app,
        placement,
        route: "ax",
        modifier: "auto",
        action: "ax_press",
      });
      if (app === "chromium") {
        add({
          app,
          placement,
          route: "ax",
          modifier: "auto",
          action: "ax_show_menu",
        });
      }
      // The adopted policy: these rows are asserted.
      for (const action of actions)
        add({ app, placement, route: "auto", modifier: "auto", action }, true);
      if (app === "chromium")
        add(
          { app, placement, route: "auto", modifier: "auto", action: "scroll" },
          true,
        );
    }
  }
  const hidden: Placement[] = ["occluded"];
  if (process.env.DESKTOP_USE_E2E_SKIP_SPACES !== "1")
    hidden.push("other_space");
  for (const placement of hidden) {
    for (const route of ["pid", "skylight_primer"] as Route[])
      for (const action of chromiumPointer)
        add({ app: "chromium", placement, route, modifier: "none", action });
    for (const action of [...chromiumPointer, "scroll"] as Action[])
      add(
        { app: "chromium", placement, route: "auto", modifier: "auto", action },
        true,
      );
  }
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
  scroll: "Row 1",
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

let chrome: ReturnType<typeof Bun.spawn> | undefined;
let pageCdp: Cdp | undefined;
let browserCdp: Cdp | undefined;
let target: Fixture | undefined;
let front: Fixture | undefined;
let restoreApp: string | undefined;
const rows: Record<string, unknown>[] = [];
const screenshots: string[] = [];
let outcome = "failed";
let failure: string | undefined;
let capability: unknown;
let arrangement = "";
try {
  target = new Fixture(resolve(dir, "appkit-target.json"));
  front = new Fixture(resolve(dir, "front.json"));
  for (const fixture of [target, front])
    assert.ok(
      await eventually(
        () => fixture.state(),
        (state) =>
          typeof state.pid === "number" && Array.isArray(state.screens),
      ),
      "fixture started",
    );
  // Prefer a large secondary display so test windows stay off the user's main work area.
  const screens = (await target.state()).screens;
  const stage =
    screens
      .slice(1)
      .filter((screen) => screen.width >= 1400 && screen.height >= 900)
      .sort((a, b) => b.width * b.height - a.width * a.height)[0] ?? screens[0];
  const at = (x: number, y: number, width: number, height: number) =>
    `frame ${Math.round(stage.x + x)} ${Math.round(stage.y + y)} ${width} ${height}`;
  const layout = {
    chrome: { x: Math.round(stage.x + 40), y: Math.round(stage.y + 60) },
    target: at(900, 60, 420, 420),
    front: at(900, 520, 420, 300),
  };
  records.push({ screens, stage, layout });
  await target.command(layout.target);
  await front.command(layout.front);
  // ---- start Chrome for Testing with a fresh temporary profile (never the user's Chrome) ----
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
  const profile = resolve(dir, "profile");
  chrome = Bun.spawn(
    [
      `${chromeApp}/Contents/MacOS/Google Chrome for Testing`,
      `--user-data-dir=${profile}`,
      "--no-first-run",
      "--no-default-browser-check",
      "--use-mock-keychain",
      "--password-store=basic",
      "--remote-debugging-port=0",
      `--window-position=${layout.chrome.x},${layout.chrome.y}`,
      "--window-size=840,720",
      pageUrl,
    ],
    { stdout: "ignore", stderr: "ignore" },
  );
  const portPath = resolve(profile, "DevToolsActivePort");
  const portText = await eventually(
    () => readFile(portPath, "utf8").catch(() => ""),
    (text) => /^\d+/.test(text),
    20000,
  );
  assert.ok(portText, "Chrome did not publish its DevTools port");
  const devtools = `http://127.0.0.1:${portText.split("\n")[0]}`;
  const pageTarget = await eventually(
    async () =>
      (
        (await (await fetch(`${devtools}/json/list`)).json()) as {
          id: string;
          type: string;
          url: string;
          webSocketDebuggerUrl: string;
        }[]
      ).find((item) => item.type === "page" && item.url.startsWith(pageUrl)),
    (item) => item !== undefined,
    15000,
  );
  assert.ok(pageTarget, "fixture page target");
  pageCdp = await Cdp.open(pageTarget.webSocketDebuggerUrl);
  const version = (await (await fetch(`${devtools}/json/version`)).json()) as {
    webSocketDebuggerUrl: string;
    Browser: string;
  };
  browserCdp = await Cdp.open(version.webSocketDebuggerUrl);
  records.push({ chrome: version.Browser, executable: chromeApp, profile });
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
  await eventually(
    () => evaluate<boolean>("typeof window.__state === 'function'"),
    (ready) => ready,
    15000,
  );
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
      if (tab.targetId !== pageTarget.id)
        await browserCdp
          .send("Target.closeTarget", { targetId: tab.targetId })
          .catch(() => {});
  };

  // ---- MCP server with an isolated build worker ----
  await mkdir(socketDir, { recursive: true, mode: 0o700 });
  const env = Object.fromEntries(
    Object.entries({
      ...process.env,
      DESKTOP_USE_APP_PATH: workerApp,
      DESKTOP_USE_SOCKET_PATH: socket,
      DESKTOP_USE_WORKER_MODE: "daemon",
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
  const permissions = await must("desktop_permissions");
  capability = permissions.pointerInput;
  records.push({ permissions });
  if (permissions.accessibility !== true) {
    outcome = "blocked";
    throw new Error(
      "Accessibility permission missing: UI verification blocked",
    );
  }
  assert.ok(capability, "desktop_permissions reports pointerInput capability");
  const apps = (await must("desktop_list_apps")).apps as {
    bundleId: string;
    isFrontmost: boolean;
  }[];
  restoreApp = apps.find((item) => item.isFrontmost)?.bundleId;

  const chromePid = String(chrome.pid);
  const ids = {
    chromium: chromePid,
    appkit: String(target.pid),
    front: String(front.pid),
  };
  const observeApp = async (app: AppType, ready?: string) => {
    const read = async () =>
      (await must("desktop_observe", {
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
    if (!found) {
      const last = await call("desktop_observe", {
        app: ids[app],
        depth: 30,
        limit: 2000,
      });
      await Bun.write(
        resolve(dir, `unready-${app}-observation.json`),
        JSON.stringify(last, null, 2),
      );
    }
    assert.ok(found, `${app} accessibility tree exposes ${ready}`);
    return found;
  };
  const chromeObservation = await observeApp("chromium", "Probe button");
  const chromeWindow = chromeObservation.windows[0].bounds;
  records.push({ chromeWindow });
  await observeApp("appkit", "Row 3");

  const frontmostPid = async () =>
    Number((await must("desktop_permissions")).frontmostPid);
  const interference: Record<string, unknown>[] = [];
  records.push({ interference });
  // Real user input in a controlled app requires a fresh observation before the next action
  // (docs/FAILURE-CONTRACT.md). Activation fails before doing anything in that case, so observing
  // after a quiet period and asking once more is not a replay of an uncertain action.
  async function activate(app: string) {
    let result = await call("desktop_activate_app", { app });
    if (result.error?.code === "user_intervention_requires_observation") {
      interference.push({
        at: new Date().toISOString(),
        app,
        error: result.error,
      });
      await Bun.sleep(900);
      await call("desktop_observe", { app });
      result = await call("desktop_activate_app", { app });
    }
    assert.ok(
      result.ok,
      `desktop_activate_app: ${JSON.stringify(result.error)}`,
    );
  }
  async function establish(c: Case) {
    if (c.placement === "other_space") {
      if (arrangement !== "other_space") {
        await activate(ids.front);
        await front?.command("fullscreen");
        await eventually(
          async () => (await front?.state())?.fullScreen === true,
          (value) => value,
        );
        await Bun.sleep(1500);
        arrangement = "other_space";
      }
    } else {
      if (arrangement === "other_space") {
        await front?.command("fullscreen");
        await eventually(
          async () => (await front?.state())?.fullScreen === false,
          (value) => value,
        );
        await Bun.sleep(1500);
        arrangement = "";
      }
      const wanted =
        c.placement === "occluded"
          ? `frame ${chromeWindow.X - 20} ${chromeWindow.Y - 20} ${chromeWindow.Width + 40} ${chromeWindow.Height + 40}`
          : layout.front;
      if (arrangement !== wanted) {
        await front?.command(wanted);
        await Bun.sleep(400);
        arrangement = wanted;
      }
    }
    const expected =
      c.placement === "foreground" ? Number(ids[c.app]) : Number(ids.front);
    if ((await frontmostPid()) !== expected) {
      await activate(c.placement === "foreground" ? ids[c.app] : ids.front);
      assert.ok(
        await eventually(frontmostPid, (pid) => pid === expected),
        `placement ${c.placement}: expected frontmost ${expected}`,
      );
      await Bun.sleep(300);
    }
    if (c.app === "chromium" && c.placement === "occluded") {
      // Chromium marks a fully covered window occluded after a short delay.
      const vis = await eventually(
        () => evaluate<string>("document.visibilityState"),
        (value) => value === "hidden",
        3000,
      );
      return {
        visibility: vis ?? (await evaluate<string>("document.visibilityState")),
      };
    }
    return {};
  }
  async function reset(c: Case) {
    if (c.app === "chromium") {
      await closeExtraTabs();
      await evaluate("window.__reset()");
    } else {
      await target?.command(
        `reset\nselect ${c.action === "list_select" ? "0" : "none"}`,
      );
      await eventually(
        async () => (await target?.state()) as FixtureState,
        (state) =>
          state.presses?.length === 0 &&
          state.links?.length === 0 &&
          state.mouse?.length === 0 &&
          JSON.stringify(state.selection) ===
            (c.action === "list_select" ? "[0]" : "[]"),
        3000,
      );
    }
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
      const judge = ({ state, tabs }: { state: PageState; tabs: number }) => {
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
        const compact = {
          ...state,
          tabs,
          log: state.log.map(
            (item) =>
              `${item.type}#${item.id}:b${item.button}${item.meta ? "+meta" : ""}:d${item.detail}${item.active ? ":ua" : ""}${item.focus ? ":focus" : ""}:${item.vis}`,
          ),
        };
        switch (c.action) {
          case "button_click":
          case "ax_press":
            return {
              received: clicks.length > 0,
              meaningOk: clicks.length === 1 && !commandSeen,
              commandSeen,
              userActivation: activation,
              detail: compact,
            };
          case "link_click":
            return {
              received: clicks.length > 0,
              meaningOk:
                clicks.length === 1 && state.hash === "#linked" && tabs === 1,
              commandSeen,
              userActivation: activation,
              detail: compact,
            };
          case "list_select":
            return {
              received: clicks.length > 0,
              meaningOk: JSON.stringify(state.selection) === '["o3"]',
              commandSeen,
              userActivation: activation,
              detail: compact,
            };
          case "input_focus":
            return {
              received: downs.length > 0,
              meaningOk: downs.length > 0 && state.active === "text",
              commandSeen,
              userActivation: activation,
              detail: compact,
            };
          case "right_click":
          case "ax_show_menu": {
            const menus = on("contextmenu", id);
            const coerced =
              clicks.length > 0 || downs.some((item) => item.button === 0);
            return {
              received:
                menus.length > 0 || downs.length > 0 || clicks.length > 0,
              meaningOk: menus.length === 1 && !coerced && !commandSeen,
              commandSeen,
              coercedToLeft: coerced,
              userActivation: activation,
              detail: compact,
            };
          }
          case "double_click": {
            const doubles = on("dblclick", id);
            return {
              received: downs.length > 0,
              meaningOk: doubles.length === 1 && !commandSeen,
              commandSeen,
              userActivation: activation,
              detail: compact,
            };
          }
          case "scroll":
            return {
              received: state.scrollTop > 0,
              meaningOk: state.scrollTop > 0,
              detail: compact,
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
      const commandSeen = (state.mouse ?? []).some((item) => item.command);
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
        default:
          return { received: false, meaningOk: false, detail };
      }
    };
    const settled = await eventually(
      async () => (await target?.state()) as FixtureState,
      (state) => judge(state).meaningOk,
      1500,
    );
    await Bun.sleep(150);
    return judge(settled ?? ((await target?.state()) as FixtureState));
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
        return call("desktop_click", {
          observationId: observation.observationId,
          elementId: element.elementId,
        });
      case "ax_show_menu":
        return call("desktop_secondary_action", {
          observationId: observation.observationId,
          elementId: element.elementId,
          action: "AXShowMenu",
        });
      case "scroll":
        return call("desktop_scroll", {
          observationId: observation.observationId,
          ...center,
          direction: "down",
          amount: 300,
        });
      case "right_click":
        return call("desktop_click", { ...base, ...center, button: "right" });
      case "double_click":
        return call("desktop_click", { ...base, ...center, count: 2 });
      default:
        return call("desktop_click", { ...base, ...center });
    }
  }

  const cases = plan();
  records.push({ plannedCases: cases.length });
  // Is the target window in front of the user's (front fixture) window in the global order?
  const ahead = (state: FixtureState | undefined, windowId: number) => {
    const order = state?.zOrder ?? [];
    const mine = order.indexOf(windowId);
    const user = order.indexOf(state?.windowNumber ?? -1);
    return mine >= 0 && user >= 0 ? mine < user : undefined;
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
      if (
        c.action === "ax_show_menu" &&
        !element.actions.includes("AXShowMenu")
      ) {
        row.skipped = "element does not expose AXShowMenu";
        return row;
      }
      const before = await must("desktop_permissions");
      const targetBefore =
        c.app === "appkit" ? await target?.state() : undefined;
      const windowId =
        c.app === "appkit"
          ? Number(targetBefore?.windowNumber)
          : observation.windows[0].windowId;
      const aheadBefore = ahead(await front?.state(), windowId);
      const actStarted = Date.now();
      const result = await perform(c, observation, element);
      row.dispatch = result.ok ? "dispatched" : result.error?.code;
      if (!result.ok) row.error = result.error;
      row.pointer = result.data.pointer;
      Object.assign(row, await effect(c));
      row.latencyMs = Date.now() - actStarted;
      const after = await must("desktop_permissions");
      const targetAfter =
        c.app === "appkit" ? await target?.state() : undefined;
      const userMoved =
        Number(after.secondsSinceUserPointerMove) <
        (Date.now() - actStarted) / 1000;
      row.frontmostBefore = before.frontmostPid;
      row.frontmostAfter = after.frontmostPid;
      row.frontChanged = before.frontmostPid !== after.frontmostPid;
      row.pointerMoved = userMoved
        ? "user-moved"
        : JSON.stringify(before.hardwarePointer) !==
          JSON.stringify(after.hardwarePointer);
      if (c.app === "appkit" && targetBefore && targetAfter)
        row.targetActivated =
          targetAfter.activations > targetBefore.activations ||
          (!targetBefore.frontmost && targetAfter.frontmost);
      if (c.placement !== "foreground" && c.placement !== "other_space") {
        const aheadAfter = ahead(await front?.state(), windowId);
        row.zOrderRaised =
          aheadBefore === undefined || aheadAfter === undefined
            ? "unknown"
            : !aheadBefore && aheadAfter;
      }
      row.pass =
        result.ok &&
        row.received === true &&
        row.meaningOk === true &&
        row.frontChanged === false &&
        row.pointerMoved !== true &&
        row.targetActivated !== true &&
        row.zOrderRaised !== true;
    } catch (error) {
      row.pass = false;
      row.harnessError = error instanceof Error ? error.message : String(error);
    }
    row.elapsedMs = Date.now() - started;
    return row;
  }
  for (const c of cases) {
    let row = await runOnce(c);
    // Physical user input during a case (pointer moved, or the intervention monitor reported
    // input in a controlled app) makes that attempt inconclusive: record it and run the case
    // once more from a fresh observation. Never retried for a clean failure.
    const interfered =
      row.pass !== true &&
      (row.pointerMoved === "user-moved" ||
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
      const shot = await call("desktop_screenshot", {
        app: ids.chromium,
        windowId: observation.windows[0].windowId,
      });
      const image = shot.content.find((item) => item.type === "image");
      if (image && image.type === "image") {
        const file = resolve(dir, `chromium-${c.placement}.png`);
        await Bun.write(file, Buffer.from(image.data, "base64"));
        screenshots.push(file);
      }
    }
  }
  if (arrangement === "other_space") {
    await front.command("fullscreen");
    await eventually(
      async () => (await front?.state())?.fullScreen === false,
      (value) => value,
    );
  }
  const asserted = rows.filter((row) => row.asserted === true);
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
  outcome = "passed";
} catch (error) {
  failure =
    error instanceof Error ? (error.stack ?? error.message) : String(error);
  console.error(failure);
  if (outcome !== "blocked") process.exitCode = 1;
} finally {
  if (restoreApp && client)
    await call("desktop_activate_app", { app: restoreApp }).catch(() => {});
  await client?.close().catch(() => {});
  await queryWorker("shutdown_if_idle", socket).catch(() => {});
  pageCdp?.close();
  browserCdp?.close();
  chrome?.kill();
  target?.process.kill();
  front?.process.kill();
  await Promise.race([chrome?.exited, Bun.sleep(5000)]);
  if (chrome && chrome.exitCode === null) chrome.kill("SIGKILL");

  await rm(socketDir, { recursive: true, force: true }).catch(() => {});
  const summary: Record<string, { pass: number; total: number }> = {};
  for (const row of rows) {
    const group = `${row.app}/${row.placement}/${row.route}/${row.modifier}`;
    summary[group] ??= { pass: 0, total: 0 };
    summary[group].total += 1;
    if (row.pass === true) summary[group].pass += 1;
  }
  const matrix = rows.map((row) => ({
    key: row.key,
    asserted: row.asserted,
    pass: row.pass,
    dispatch: row.dispatch,
    received: row.received,
    meaningOk: row.meaningOk,
    commandSeen: row.commandSeen,
    coercedToLeft: row.coercedToLeft,
    userActivation: row.userActivation,
    frontChanged: row.frontChanged,
    targetActivated: row.targetActivated,
    pointerMoved: row.pointerMoved,
    visibility: row.visibility,
    skipped: row.skipped,
  }));
  await Bun.write(
    resolve(dir, "result.json"),
    JSON.stringify(
      {
        outcome,
        failure,
        observedAt: new Date().toISOString(),
        machine: "macOS 27.0.1 (26A434), Apple M3 Max, two displays",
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
      passed: rows.filter((row) => row.pass === true).length,
    }),
  );
}
