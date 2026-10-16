// Chromium/Electron-safe background pointer input and the ⌘-click question.
// Repeat: bun run build && lockf -t 5400 -k ~/Library/Caches/desktop-use-mcp/e2e-suite.lock bun e2e/chromium-input.ts
//
// Drives Chrome for Testing (Playwright's installed copy, fresh profile) and an AppKit list fixture
// only through the desktop_* MCP tools; page results are read over raw CDP Runtime.evaluate (no
// input or emulation domains). Writes artifacts/chromium-input-<timestamp>/result.json with the
// route × app type × placement × action matrix.
//
// The user keeps working while this runs: nothing is ever activated or put in full screen.
// Chrome and the fixtures start with `open -g -n`; the suite fails if the frontmost app changes.
// Foreground cases need DESKTOP_USE_E2E_FOREGROUND=1 (they activate the targets, then restore the
// original app) and are otherwise recorded as skipped. DESKTOP_USE_E2E_FILTER (a regex over case
// keys) runs a subset.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, readdir, readFile, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { queryWorker } from "../src/native.js";
import { stageTestWorker } from "./test-worker.js";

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
// One stable worker path for every E2E suite keeps a single Screen Recording approval.
const workerApp = await stageTestWorker(root);
const foregroundAllowed = process.env.DESKTOP_USE_E2E_FOREGROUND === "1";
const filter = process.env.DESKTOP_USE_E2E_FILTER
  ? new RegExp(process.env.DESKTOP_USE_E2E_FILTER)
  : undefined;

// ---------- AppKit fixture ----------
const fixtureApp = resolve(
  root,
  "build/Desktop Use Chromium Input Fixture.app",
);
await mkdir(`${fixtureApp}/Contents/MacOS`, { recursive: true });
await Bun.write(
  `${fixtureApp}/Contents/Info.plist`,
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
  windowNumber: number;
  screens: Rect[];
  zOrder: number[];
};
class Fixture {
  pid = 0;
  constructor(readonly path: string) {}
  /** Launches without activation; the fixture itself never activates. */
  launch(hidden = false) {
    execFileSync("/usr/bin/open", [
      "-g",
      "-n",
      fixtureApp,
      "--args",
      this.path,
      ...(hidden ? ["hidden"] : []),
    ]);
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
const foregroundSkip =
  "activates an app; runs only with DESKTOP_USE_E2E_FOREGROUND=1";
function plan(): Case[] {
  const cases: Case[] = [];
  const add = (c: Omit<Case, "asserted">, asserted = false) => {
    const item = { ...c, asserted };
    if (!filter || filter.test(key(item))) cases.push(item);
  };
  for (const app of ["chromium", "appkit"] as AppType[]) {
    const actions = app === "chromium" ? chromiumPointer : appkitPointer;
    for (const placement of ["background", "foreground"] as Placement[]) {
      const skip =
        placement === "foreground" && !foregroundAllowed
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
              !foregroundAllowed
                ? "⌘-click on a link activates Chrome; runs only with DESKTOP_USE_E2E_FOREGROUND=1"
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
      if (app === "chromium")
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
const target = new Fixture(resolve(dir, "appkit-target.json"));
const cover = new Fixture(resolve(dir, "cover.json"));
const records: Record<string, unknown>[] = [];
const rows: Record<string, unknown>[] = [];
const screenshots: string[] = [];
const interference: Record<string, unknown>[] = [];
let outcome = "failed";
let failure: string | undefined;
let capability: unknown;
const suiteFront: { before?: unknown; afterLaunch?: unknown; after?: unknown } =
  {};
let originalFront: { pid: number; bundleId?: string } | undefined;
try {
  // ---- MCP server with the staged build worker, before anything is launched ----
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
  records.push({ permissions, foregroundAllowed });
  if (permissions.accessibility !== true) {
    outcome = "blocked";
    throw new Error(
      "Accessibility permission missing: UI verification blocked",
    );
  }
  assert.ok(capability, "desktop_permissions reports pointerInput capability");
  const frontApp = async () => {
    const apps = (await must("desktop_list_apps")).apps as {
      pid: number;
      bundleId: string;
      isFrontmost: boolean;
    }[];
    const front = apps.find((item) => item.isFrontmost);
    return { pid: front?.pid ?? 0, bundleId: front?.bundleId };
  };
  originalFront = await frontApp();
  suiteFront.before = originalFront;

  // ---- fixtures and Chrome for Testing, all launched without activation ----
  target.launch();
  cover.launch(true);
  for (const fixture of [target, cover]) {
    const state = await eventually(
      () => fixture.state(),
      (value) => typeof value.pid === "number" && Array.isArray(value.screens),
      15000,
    );
    assert.ok(state, "fixture started");
    fixture.pid = state.pid;
  }
  // Prefer a large secondary display so test windows stay off the user's main work area.
  const screens = (await target.state()).screens;
  const stage =
    screens
      .slice(1)
      .filter((screen) => screen.width >= 1400 && screen.height >= 900)
      .sort((a, b) => b.width * b.height - a.width * a.height)[0] ?? screens[0];
  const chromeAt = {
    x: Math.round(stage.x + 40),
    y: Math.round(stage.y + 60),
  };
  const targetFrame = `${Math.round(stage.x + 900)} ${Math.round(stage.y + 60)} 420 420`;
  records.push({ screens, stage, chromeAt, targetFrame });
  await target.command(`frame ${targetFrame}`);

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
  execFileSync("/usr/bin/open", [
    "-g",
    "-n",
    "-a",
    chromeApp,
    "--args",
    `--user-data-dir=${profile}`,
    "--no-first-run",
    "--no-default-browser-check",
    "--use-mock-keychain",
    "--password-store=basic",
    "--remote-debugging-port=0",
    `--window-position=${chromeAt.x},${chromeAt.y}`,
    "--window-size=840,720",
    pageUrl,
  ]);
  const portText = await eventually(
    () => readFile(resolve(profile, "DevToolsActivePort"), "utf8"),
    (text) => /^\d+/.test(text),
    20000,
  );
  assert.ok(portText, "Chrome did not publish its DevTools port");
  const devtools = `http://127.0.0.1:${portText.split("\n")[0]}`;
  const version = (await (await fetch(`${devtools}/json/version`)).json()) as {
    webSocketDebuggerUrl: string;
    Browser: string;
  };
  browserCdp = await Cdp.open(version.webSocketDebuggerUrl);
  const processes = await browserCdp.send<{
    processInfo: { type: string; id: number }[];
  }>("SystemInfo.getProcessInfo");
  chromePid =
    processes.processInfo.find((item) => item.type === "browser")?.id ?? 0;
  assert.ok(chromePid > 0, "Chrome browser process id");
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
  records.push({
    chrome: version.Browser,
    chromePid,
    executable: chromeApp,
    profile,
  });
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
  // Launching must not have changed the user's frontmost app.
  await Bun.sleep(1500);
  suiteFront.afterLaunch = await frontApp();
  const testPids = () => [chromePid, target.pid, cover.pid];
  assert.ok(
    !testPids().includes((suiteFront.afterLaunch as { pid: number }).pid),
    `a test app took the foreground at launch: ${JSON.stringify(suiteFront.afterLaunch)}`,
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

  const ids = { chromium: String(chromePid), appkit: String(target.pid) };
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
    if (!found)
      await Bun.write(
        resolve(dir, `unready-${app}-observation.json`),
        JSON.stringify(
          await call("desktop_observe", {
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
  const chromeWindow = (await observeApp("chromium", "Probe button")).windows[0]
    .bounds;
  records.push({ chromeWindow });
  await observeApp("appkit", "Row 3");

  // Real user input in a controlled app requires a fresh observation before the next action
  // (docs/FAILURE-CONTRACT.md). Activation fails before doing anything in that case, so observing
  // after a quiet period and asking once more is not a replay of an uncertain action.
  async function activate(app: string) {
    assert.ok(
      foregroundAllowed,
      "activation is gated by DESKTOP_USE_E2E_FOREGROUND=1",
    );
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
  let covered = false;
  async function establish(c: Case) {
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
    const frontmost = Number((await must("desktop_permissions")).frontmostPid);
    if (c.placement === "foreground") {
      if (frontmost !== Number(ids[c.app])) {
        await activate(ids[c.app]);
        assert.ok(
          await eventually(
            async () =>
              Number((await must("desktop_permissions")).frontmostPid),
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
    if (c.app === "chromium" && c.placement !== "foreground")
      return {
        visibility: await evaluate<string>("document.visibilityState"),
      };
    return {};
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
          case "scroll":
            return {
              detail,
              received: state.scrollTop > 0,
              meaningOk: state.scrollTop > 0,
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
      if (c.app === "chromium")
        row.chromeOnScreen = observation.windows[0]?.onScreen;
      if (
        c.action === "ax_show_menu" &&
        !element.actions.includes("AXShowMenu")
      ) {
        row.skipped = "element does not expose AXShowMenu";
        return row;
      }
      const before = await must("desktop_permissions");
      const windowId =
        c.app === "appkit"
          ? (await target.state()).windowNumber
          : observation.windows[0].windowId;
      const orderBefore = (await target.state()).zOrder;
      const activationsBefore = (await target.state()).activations;
      const actStarted = Date.now();
      const result = await perform(c, observation, element);
      row.dispatch = result.ok ? "dispatched" : result.error?.code;
      if (!result.ok) row.error = result.error;
      row.pointer = result.data.pointer;
      if (result.data.warning) row.warning = result.data.warning;
      Object.assign(row, await effect(c));
      row.latencyMs = Date.now() - actStarted;
      const after = await must("desktop_permissions");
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
        const passed = overtaken(orderBefore, targetAfter.zOrder, windowId);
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
      const shot = await call("desktop_screenshot", {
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
  if (foregroundAllowed && originalFront?.bundleId)
    await activate(originalFront.bundleId);
  suiteFront.after = await frontApp();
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
    !rows.some((row) => row.frontTakenByTest === true && row.asserted),
    "an adopted-policy action brought a test app to the front",
  );
  assert.equal(
    (suiteFront.after as { pid: number }).pid,
    originalFront.pid,
    `the frontmost app changed during the suite: ${JSON.stringify(suiteFront)}`,
  );
  outcome = "passed";
} catch (error) {
  failure =
    error instanceof Error ? (error.stack ?? error.message) : String(error);
  console.error(failure);
  if (outcome !== "blocked") process.exitCode = 1;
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
  await rm(socketDir, { recursive: true, force: true }).catch(() => {});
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
    chromeOnScreen: row.chromeOnScreen,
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
        foregroundAllowed,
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
