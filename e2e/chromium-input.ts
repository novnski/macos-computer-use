import {
  alive,
  chromiumCommandLinkCases,
  eventually,
  key,
  measurementSkip,
  page,
} from "./chromium-input-support.js";

export { alive, eventually, key, measurementSkip, page };

import type {
  Action,
  AppType,
  Case,
  Element,
  FixtureState,
  Modifier,
  Observation,
  Placement,
  Rect,
  Route,
} from "./chromium-input-support.js";

export type {
  Action,
  AppType,
  Case,
  Element,
  FixtureState,
  Modifier,
  Observation,
  Placement,
  Rect,
  Route,
};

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
import { mkdir, readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type { Client } from "@modelcontextprotocol/client";
import { queryWorker } from "../src/native.js";
import { phase1 } from "./chromium-input-phase-01.js";
import { phase2 } from "./chromium-input-phase-02.js";
import { phase3 } from "./chromium-input-phase-03.js";
import { phase4 } from "./chromium-input-phase-04.js";
import { phase5 } from "./chromium-input-phase-05.js";
import { phase6 } from "./chromium-input-phase-06.js";
import {
  type FrontmostApp,
  foregroundSkipReason,
  foregroundTests,
  frontmostApp,
  launchInBackground,
} from "./focus-guard.js";
import { socketPath } from "./socket-dir.js";
import { stageTestWorker } from "./test-worker.js";

export const root = resolve(import.meta.dir, "..");
export const stamp = new Date().toISOString().replace(/[:.]/g, "-");
export const dir = resolve(root, `artifacts/chromium-input-${stamp}`);
await mkdir(dir, { recursive: true });
export const socket = socketPath();
// One stable worker path for every E2E suite keeps a single Screen Recording approval.
export const workerApp = await stageTestWorker(root);

export const filter = process.env.MACOS_COMPUTER_USE_E2E_FILTER
  ? new RegExp(process.env.MACOS_COMPUTER_USE_E2E_FILTER)
  : undefined;

// ---------- AppKit fixture ----------
export const fixtureApp = resolve(
  root,
  "build/macOS Computer Use Chromium Input Fixture.app",
);
await mkdir(`${fixtureApp}/Contents/MacOS`, { recursive: true });
await Bun.write(
  `${fixtureApp}/Contents/Info.plist`,
  `<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>dev.novnski.macos-computer-use.fixture.chromium-input</string><key>CFBundleName</key><string>Chromium Input Fixture</string><key>CFBundleExecutable</key><string>chromium-input-fixture</string><key>CFBundlePackageType</key><string>APPL</string></dict></plist>`,
);
export const compile = Bun.spawn(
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

export class Fixture {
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

// ---------- Chromium page ----------

// A file page needs no network: Chrome's network service may be refused loopback connections
// inside a command sandbox (observed: ERR_ADDRESS_INVALID while curl succeeded).
export const pagePath = resolve(dir, "fixture-page.html");
await Bun.write(pagePath, page);
export const pageUrl = pathToFileURL(pagePath).href;

export class Cdp {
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
export let client: Client | undefined;
export async function call(name: string, args: Record<string, unknown> = {}) {
  assert.ok(client);
  const result = await client.callTool({ name, arguments: args });
  const structured = result.structuredContent as
    | {
        ok: boolean;
        data?: Record<string, unknown>;
        error?: {
          code: string;
          message: string;
          details?: Record<string, unknown>;
        };
      }
    | undefined;
  return {
    ok: structured?.ok === true,
    data: structured?.data ?? {},
    error: structured?.error,
    content: result.content,
  };
}
export async function must(name: string, args: Record<string, unknown> = {}) {
  const result = await call(name, args);
  assert.ok(result.ok, `${name}: ${JSON.stringify(result.error)}`);
  return result.data;
}

// ---------- matrix ----------

export const chromiumPointer: Action[] = [
  "button_click",
  "link_click",
  "list_select",
  "input_focus",
  "right_click",
  "double_click",
];
export const appkitPointer: Action[] = [
  "button_click",
  "link_click",
  "list_select",
  "right_click",
  "double_click",
];
export const eventRoutes: Route[] = ["pid", "skylight", "skylight_primer"];
export const foregroundSkip = foregroundSkipReason;
// Chrome activates itself when it shows a browser window, even when launched with `open -g -n`
// (artifacts/chromium-input-2026-10-16T13-06-48-362Z), so its visible-window column runs only
// when taking the foreground is allowed. Earlier measurements are in docs/features/chromium-input.md.
export const chromiumSkip = foregroundTests
  ? undefined
  : `Chrome for Testing takes the foreground when it shows a window (measured); ${foregroundSkipReason}`;
// Rows of an explicit route or modifier measure what each route delivers (docs/features/chromium-
// input.md); the suite-wide "no test app came to the front" check is what they assert, and only
// for an app in the background (background and occluded placements). Those rows always run:
// every action on every route an agent can name (pointerRoute) must preserve the background
// placement. Unsupported background Chromium Command-click rows assert clean refusal.
// Explicit-route rows with the app already in front assert nothing, so they run on request. The adopted policy's rows (route auto) and the AX rows always run (docs/features/
// evaluation.md, "E2E suite budget").
export const routeMatrix =
  process.env.MACOS_COMPUTER_USE_E2E_ROUTE_MATRIX === "1" || Boolean(filter);

export function plan(): Case[] {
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
    for (const placement of ["background", "foreground"] as const) {
      const skip =
        placement === "foreground" && !foregroundTests
          ? foregroundSkip
          : undefined;
      const modifiers: Modifier[] =
        placement === "foreground" ? ["none"] : ["command", "none"];
      for (const route of eventRoutes)
        for (const modifier of modifiers)
          for (const action of actions) {
            const commandLink =
              app === "chromium" &&
              modifier === "command" &&
              action === "link_click";
            add(
              {
                app,
                placement,
                route,
                modifier,
                action,
                skip,
                ...(app === "chromium" && modifier === "command"
                  ? {
                      expectedRefusal:
                        "chromium_command_click_requires_foreground" as const,
                    }
                  : {}),
              },
              commandLink,
            );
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
      if (app === "chromium") {
        for (const row of chromiumCommandLinkCases(placement, skip))
          add(row, true);
      }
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

export const labels: Record<string, string> = {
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
export const appkitLabels: Record<string, string> = {
  button_click: "Press",
  ax_press: "Press",
  link_click: "Open link",
  list_select: "Row 3",
  right_click: "Row 2",
  double_click: "Row 4",
  scroll: "Fixture scroller",
};
export const preferredRoles: Record<string, string[]> = {
  button_click: ["AXButton"],
  ax_press: ["AXButton"],
  link_click: ["AXLink", "AXButton"],
  input_focus: ["AXTextField"],
  right_click: ["AXButton", "AXGroup", "AXStaticText"],
  ax_show_menu: ["AXButton", "AXGroup"],
  double_click: ["AXButton", "AXGroup", "AXStaticText"],
  scroll: ["AXGroup", "AXScrollArea"],
};
export function locate(
  observation: Observation,
  label: string,
  action: Action,
) {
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

export let chromePid = 0;
export let pageCdp: Cdp | undefined;
export let browserCdp: Cdp | undefined;
export const target = new Fixture(resolve(dir, "appkit-target.json"), "target");
export const cover = new Fixture(resolve(dir, "cover.json"), "cover");
export const records: Record<string, unknown>[] = [];
export const rows: Record<string, unknown>[] = [];
export const screenshots: string[] = [];
export const interference: Record<string, unknown>[] = [];
export let outcome = "failed";
export let failure: string | undefined;
export let capability: unknown;
export const suiteFront: Record<string, unknown> = {};
// Read from LaunchServices before anything starts; nothing here may take it from the user.
export const originalFront: FrontmostApp = frontmostApp();
suiteFront.before = originalFront;
try {
  let { permissions, pageTargetId, evaluate, testPids, pageTabs } =
    await phase1({
      workerApp,
      socket,
      get client() {
        return client;
      },
      set client(value) {
        client = value;
      },
      root,
      must,
      get capability() {
        return capability;
      },
      set capability(value) {
        capability = value;
      },
      records,
      get outcome() {
        return outcome;
      },
      set outcome(value) {
        outcome = value;
      },
      cover,
      target,
      suiteFront,
      originalFront,
      get pageCdp() {
        return pageCdp;
      },
      set pageCdp(value) {
        pageCdp = value;
      },
      chromiumSkip,
      dir,
      get browserCdp() {
        return browserCdp;
      },
      set browserCdp(value) {
        browserCdp = value;
      },
      Cdp,
      get chromePid() {
        return chromePid;
      },
      set chromePid(value) {
        chromePid = value;
      },
      pageUrl,
      eventually,
    });
  const {
    ids,
    observeApp,
    activate,
    establish,
    windowOrder,
    scrollStart,
    scrollerPosition,
    wheelTowardEnd,
    placeScroller,
    reset,
  } = await phase2({
    get browserCdp() {
      return browserCdp;
    },
    set browserCdp(value) {
      browserCdp = value;
    },
    pageTabs,
    get pageTargetId() {
      return pageTargetId;
    },
    set pageTargetId(value) {
      pageTargetId = value;
    },
    get chromePid() {
      return chromePid;
    },
    set chromePid(value) {
      chromePid = value;
    },
    target,
    must,
    eventually,
    dir,
    call,
    chromiumSkip,
    records,
    interference,
    originalFront,
    cover,
    testPids,
    evaluate,
  });
  const { effect } = await phase3({
    evaluate,
    pageTabs,
    scrollStart,
    eventually,
    target,
  });
  const { perform, overtaken } = await phase4({ call });
  const { runOnce, cases } = await phase5({
    key,
    windowOrder,
    establish,
    reset,
    labels,
    appkitLabels,
    observeApp,
    locate,
    must,
    target,
    perform,
    effect,
    placeScroller,
    call,
    eventually,
    scrollerPosition,
    scrollStart,
    wheelTowardEnd,
    testPids,
    overtaken,
    plan,
    records,
    interference,
  });
  await phase6({
    cases,
    rows,
    key,
    runOnce,
    interference,
    permissions,
    observeApp,
    call,
    ids,
    dir,
    screenshots,
    records,
    originalFront,
    activate,
    filter,
    suiteFront,
    get outcome() {
      return outcome;
    },
    set outcome(value) {
      outcome = value;
    },
  });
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
    expectedRefusal: row.expectedRefusal,
    foregroundLease: row.foregroundLease,
    refusalVerified: row.refusalVerified,
    authorityReuse: row.authorityReuse,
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
        machine:
          records.find((record) => typeof record.machine === "string")
            ?.machine ?? "unavailable",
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
