import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { resolve } from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import {
  productLaunch,
  productRuntime,
} from "../scripts/product-entrypoints.js";
import {
  type BackgroundApp,
  foregroundTests,
  frontmostApp,
} from "./focus-guard.js";
import { privateForegroundPolicy } from "./foreground-policy-file.js";
import { phase1 } from "./run-phase-01.js";
import { phase2 } from "./run-phase-02.js";
import { phase3 } from "./run-phase-03.js";
import { phase4 } from "./run-phase-04.js";
import { privateEngineEnvironment } from "./rust-environment.js";
import { socketPath } from "./socket-dir.js";
import { stageTestWorker } from "./test-worker.js";

export const root = resolve(import.meta.dir, "..");
await stageTestWorker(root);
// The daemon transport runs on a private socket: the shared control socket belongs to the user's
// own clients, which must never end up talking to a test build.
export const privateSocket =
  process.env.MACOS_COMPUTER_USE_WORKER_MODE === "daemon" &&
  !process.env.MACOS_COMPUTER_USE_SOCKET_PATH
    ? socketPath()
    : undefined;
if (privateSocket) process.env.MACOS_COMPUTER_USE_SOCKET_PATH = privateSocket;
// Blocks that ran in both runs run once, where they belong (docs/features/evaluation.md, "E2E
// suite budget"). The daemon is the production worker (the default, and the CLI's), launched by
// LaunchServices rather than spawned, which macOS 14+ activation rules tell apart: foreground
// activation, the turn cleanup and the full-screen Space run in the daemon run (native-daemon).
// The forced-inversion scroll starts its own stdio server, so it runs in the stdio run (native).
export const daemonRun =
  process.env.MACOS_COMPUTER_USE_WORKER_MODE === "daemon";
export const daemonCovers =
  "covered by the daemon run (native-daemon), the production worker mode";
export const stdioCovers =
  "covered by the stdio run (native): the case starts its own stdio server";
export const directory = resolve(
  root,
  `artifacts/e2e-${new Date().toISOString().replace(/[:.]/g, "-")}`,
);
await mkdir(directory, { recursive: true });
export const fixtureBundle = resolve(
  root,
  "build/macOS Computer Use Fixture.app/Contents",
);
await mkdir(`${fixtureBundle}/MacOS`, { recursive: true });
await Bun.write(
  `${fixtureBundle}/Info.plist`,
  `<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>dev.novnski.macos-computer-use.fixture</string><key>CFBundleName</key><string>macOS Computer Use Fixture</string><key>CFBundleExecutable</key><string>macos-computer-use-fixture</string><key>CFBundlePackageType</key><string>APPL</string></dict></plist>`,
);
export const probe = Bun.spawn(
  ["xcrun", "clang", "-c", "e2e/AlertProbe.c", "-o", "build/AlertProbe.o"],
  { cwd: root, stdout: "inherit", stderr: "inherit" },
);
assert.equal(await probe.exited, 0, "alert probe compile");
export const compile = Bun.spawn(
  [
    "xcrun",
    "swiftc",
    "-swift-version",
    "5",
    "-framework",
    "AppKit",
    "e2e/Fixture.swift",
    "build/AlertProbe.o",
    "-o",
    `${fixtureBundle}/MacOS/macos-computer-use-fixture`,
  ],
  { cwd: root, stdout: "inherit", stderr: "inherit" },
);
assert.equal(await compile.exited, 0, "fixture compile");

// The daemon run's foreground steps activate the fixture on purpose, so its private engine runs
// under "always"; the stdio run stays on the shipped default ("never").
export const foregroundPolicy =
  daemonRun && foregroundTests
    ? await privateForegroundPolicy(directory)
    : undefined;
export const client = new Client({
  name: "macos-computer-use-e2e",
  version: "0.1.0",
});
export const transport = new StdioClientTransport({
  ...productLaunch(root, "mcp", {
    ...process.env,
    ...(foregroundPolicy
      ? { MACOS_COMPUTER_USE_FOREGROUND_POLICY_FILE: foregroundPolicy }
      : {}),
    MACOS_COMPUTER_USE_WORKER_MODE:
      process.env.MACOS_COMPUTER_USE_WORKER_MODE ?? "stdio",
  } as Record<string, string>),
  stderr: "pipe",
});
await client.connect(transport);
export const steps: Record<string, unknown>[] = [];
export let fixture: BackgroundApp | undefined;
export let companion: ReturnType<typeof Bun.spawn> | undefined;
export const userFront = frontmostApp();
export const statePath = resolve(directory, "fixture-state.json");
export const fixtureCommand = (text: string) =>
  Bun.write(`${statePath}.cmd`, text);
export async function clipboardText() {
  const paste = Bun.spawn(["pbpaste"], { stdout: "pipe" });
  return await new Response(paste.stdout).text();
}
export let restoreApp: string | undefined;
export type Element = {
  elementId: string;
  role: string;
  title: string;
  value: string;
  description: string;
  actions: string[];
  bounds?: { x: number; y: number; width: number; height: number };
};
export type Observation = {
  observationId: string;
  elements: Element[];
  windows: {
    windowId: number;
    onScreen?: boolean;
    bounds: { X: number; Y: number; Width: number; Height: number };
  }[];
};
export async function call(
  name: string,
  args: Record<string, unknown> = {},
  expectedError?: string,
  via: Client = client,
) {
  const result = await via.callTool({ name, arguments: args });
  const structured = result.structuredContent as
    | {
        ok: boolean;
        data?: Record<string, unknown>;
        error?: { code: string; message: string };
      }
    | undefined;
  steps.push({
    name,
    args,
    result: structured ?? {
      content: result.content.map((item) =>
        item.type === "image"
          ? { type: item.type, mimeType: item.mimeType }
          : item,
      ),
    },
  });
  if (expectedError) assert.equal(structured?.error?.code, expectedError);
  else
    assert.equal(
      result.isError ?? false,
      false,
      JSON.stringify(structured ?? result.content),
    );
  return { result, data: structured?.data ?? {} };
}
export const app = "dev.novnski.macos-computer-use.fixture";
export async function observe(): Promise<Observation> {
  const { data } = await call("macos_observe", { app });
  return data as unknown as Observation;
}
export async function eventually<T>(
  read: () => Promise<T>,
  predicate: (value: T) => boolean,
  label: string,
): Promise<T> {
  const deadline = Date.now() + 8000;
  do {
    const value = await read();
    if (predicate(value)) return value;
    await Bun.sleep(150);
  } while (Date.now() < deadline);
  throw new Error(`Postcondition failed: ${label}`);
}
export async function fixtureState(): Promise<Record<string, unknown>> {
  const file = Bun.file(resolve(directory, "fixture-state.json"));
  return (await file.exists()) ? await file.json() : {};
}
export function element(
  state: Observation,
  predicate: (item: Element) => boolean,
  label: string,
): Element {
  const found = state.elements.find(predicate);
  assert.ok(found, `${label} missing from accessibility observation`);
  return found;
}
// Wheel direction (regression from 4acd59c): each direction starts mid-document, so a wheel
// sent the wrong way can move and is caught. From the top, a wrong-way "down" cannot move and
// the scroll-bar fallback hid it. Besides the position, the sign of every wheel delta AppKit
// delivered must point the requested way (negative scrollingDelta scrolls toward the end), so
// a fallback that repairs a wrong-way wheel still fails here. Tested under this Mac's
// natural-scrolling setting only (docs/features/chromium-input.md, "Scroll direction").
export async function scrollDirections() {
  const results: Record<string, unknown>[] = [];
  for (const [direction, axis, sign] of [
    ["down", "scrollY", 1],
    ["up", "scrollY", -1],
    ["right", "scrollX", 1],
    ["left", "scrollX", -1],
  ] as const) {
    await fixtureCommand("scroll 300 600\nclearevents");
    const start = await eventually(
      fixtureState,
      (value) =>
        Math.abs(Number(value.scrollX) - 300) < 1 &&
        Math.abs(Number(value.scrollY) - 600) < 1 &&
        (value.events as unknown[]).length === 0,
      `${direction} scroll start position`,
    );
    const state = await observe();
    const dispatched = await call("macos_scroll", {
      observationId: state.observationId,
      elementId: element(
        state,
        (item) =>
          item.role === "AXScrollArea" &&
          item.description !== "Fixture rich text area",
        "scroll area",
      ).elementId,
      direction,
      amount: 150,
      delivery: "background",
    });
    await eventually(
      fixtureState,
      (value) => (Number(value[axis]) - Number(start[axis])) * sign > 0,
      `${direction} scroll moves ${direction}`,
    );
    // AppKit smooths one wheel event over about 250 ms; read after the tail.
    await Bun.sleep(400);
    const settled = await fixtureState();
    const wheel = (settled.events as Record<string, number>[])
      .filter((event) => event.type === 22)
      .map((event) => ({
        towardEnd: -(axis === "scrollY" ? event.deltaY : event.deltaX),
        inverted: event.inverted,
        cgInverted: event.cgInverted,
      }));
    const scroll = dispatched.data.scroll as Record<string, unknown>;
    results.push({
      direction,
      before: start[axis],
      after: settled[axis],
      scroll,
      wheelEvents: wheel.length,
      firstWheel: wheel[0],
    });
    assert.ok(
      (Number(settled[axis]) - Number(start[axis])) * sign > 0,
      `${direction} scroll stays moved ${direction}: ${JSON.stringify(results.at(-1))}`,
    );
    assert.ok(
      wheel.every((event) => event.towardEnd * sign >= 0),
      `every delivered ${direction} wheel delta points ${direction}: ${JSON.stringify(results.at(-1))}`,
    );
    if (productRuntime() === "rust")
      assert.equal(
        scroll.direction,
        direction,
        "scroll result preserves the requested axis direction",
      );
    assert.equal(
      productRuntime() === "rust" ? scroll.effectDirection : scroll.direction,
      "requested",
      `${direction} result reports the observed direction: ${JSON.stringify(scroll)}`,
    );
  }
  return results;
}
// A wheel that went the wrong way must be repaired through the scroll bar and reported as
// `wheel: "opposite"`, never as moved. A second stdio worker is given the opposite inversion
// (MACOS_COMPUTER_USE_WHEEL_INVERTED), so its wheel really goes up for "down" where this session
// honors wheels. Where wheels are ignored (a VM), the repair reports `ignored` instead.
export async function wrongWayScroll(measured: Record<string, unknown>) {
  const inverted = (measured.wheelInversion as { inverted: boolean }).inverted;
  const forced = new Client({
    name: "macos-computer-use-e2e-wrong-way",
    version: "0.1.0",
  });
  // Rust reads the override in the app-owned engine, not in the MCP process.
  // Give this VM-only comparison its own private headless engine and socket.
  const controlSocket =
    productRuntime() === "rust" ? socketPath("inverse.sock") : undefined;
  const engineSocket = controlSocket ? `${controlSocket}.engine` : undefined;
  const stopFile = controlSocket
    ? resolve(directory, "inverse-engine.stop")
    : undefined;
  const forcedEnv = {
    ...process.env,
    MACOS_COMPUTER_USE_WORKER_MODE: "stdio",
    MACOS_COMPUTER_USE_WHEEL_INVERTED: inverted ? "0" : "1",
    ...(controlSocket
      ? {
          MACOS_COMPUTER_USE_SOCKET_PATH: controlSocket,
          MACOS_COMPUTER_USE_ENGINE_SOCKET: engineSocket,
          MACOS_COMPUTER_USE_STOP_FILE: stopFile,
        }
      : {}),
  };
  const selectedEnv = controlSocket
    ? privateEngineEnvironment(root, forcedEnv, "engine-host")
    : (forcedEnv as Record<string, string>);
  try {
    await forced.connect(
      new StdioClientTransport({
        ...productLaunch(root, "mcp", selectedEnv),
        stderr: "pipe",
      }),
    );
    await fixtureCommand("scroll 300 600\nclearevents");
    const start = await eventually(
      fixtureState,
      (value) =>
        Math.abs(Number(value.scrollY) - 600) < 1 &&
        (value.events as unknown[]).length === 0,
      "wrong-way scroll start position",
    );
    const state = (await call("macos_observe", { app }, undefined, forced))
      .data as unknown as Observation;
    const scroll = (
      await call(
        "macos_scroll",
        {
          observationId: state.observationId,
          elementId: element(
            state,
            (item) =>
              item.role === "AXScrollArea" &&
              item.description !== "Fixture rich text area",
            "scroll area",
          ).elementId,
          direction: "down",
          amount: 150,
          delivery: "background",
        },
        undefined,
        forced,
      )
    ).data.scroll as Record<string, unknown>;
    await Bun.sleep(400);
    const settled = await fixtureState();
    const wheel = (settled.events as Record<string, number>[])
      .filter((event) => event.type === 22)
      .map((event) => -event.deltaY);
    const result = {
      before: start.scrollY,
      after: settled.scrollY,
      scroll,
      wheelTowardEnd: wheel.slice(0, 4),
    };
    const detail = JSON.stringify(result);
    assert.equal(
      (scroll.wheelInversion as { source: string }).source,
      "override",
      detail,
    );
    assert.ok(!("moved" in scroll), `no moved flag: ${detail}`);
    assert.equal(scroll.route, "scroll_bar", detail);
    assert.equal(
      scroll.wheel,
      measured.route === "wheel_event" ? "opposite" : "ignored",
      detail,
    );
    if (scroll.wheel === "opposite")
      assert.ok(
        wheel.some((delta) => delta < 0),
        `the forced wheel really went up: ${detail}`,
      );
    if (productRuntime() === "rust")
      assert.equal(scroll.direction, "down", detail);
    assert.equal(
      productRuntime() === "rust" ? scroll.effectDirection : scroll.direction,
      "requested",
      detail,
    );
    assert.ok(Number(settled.scrollY) > Number(start.scrollY), detail);
    return result;
  } finally {
    await forced.close();
    if (stopFile && engineSocket) {
      // Stop only this test's private engine and prove its endpoint was removed.
      await Bun.write(stopFile, "stop\n");
      await eventually(
        async () => existsSync(engineSocket),
        (exists) => !exists,
        "forced engine stopped",
      );
    }
    // The other worker's wheel is external input to this session's intervention monitor, which
    // requires a fresh read after 750 ms without target input before the next action.
    await Bun.sleep(1000);
    await observe();
  }
}
// An action's successor is private to its own cell: a later cell cannot refresh from it, and
// the refused paste delivers nothing (docs/features/rust-javascript.md).
async function jsSuccessorStaysInItsCell() {
  await call("js", {
    code: "await bgApp.getAXState({emit:false,disableDiffing:true}); void 0;",
  });
  const first = await call("js", {
    code: 'await bgApp.pressKey("super+a"); nodeRepl.write(JSON.stringify({successor:(await bgApp.getLastResult()).requiresObservation===false}));',
  });
  const before = await fixtureState();
  const refused = await call("js", {
    code: 'var crossCell; try { await bgApp.paste("must-not-paste"); crossCell="unexpected-success"; } catch (error) { crossCell=String(error.code)+" "+String(error.message); } nodeRepl.write(crossCell);',
  });
  const text = JSON.stringify(refused.result.content);
  const detail = `${JSON.stringify(first.result.content).slice(-200)} ${text.slice(-200)}`;
  assert.ok(!text.includes("unexpected-success"), detail);
  assert.match(text, /stale_observation|observation_required/, detail);
  await Bun.sleep(300);
  const after = await fixtureState();
  for (const key of ["text", "richText", "pasteCalls"])
    assert.deepEqual(after[key], before[key], `refused paste kept ${key}`);
}
export let outcome = "failed";
export let failure: string | undefined;
try {
  let {
    permissions,
    state,
    backgroundStarted,
    beforeBackground,
    verifySecureKeys,
    typedLines,
  } = await phase1({
    client,
    steps,
    call,
    get restoreApp() {
      return restoreApp;
    },
    set restoreApp(value) {
      restoreApp = value;
    },
    get fixture() {
      return fixture;
    },
    set fixture(value) {
      fixture = value;
    },
    fixtureBundle,
    directory,
    fixtureState,
    eventually,
    observe,
    app,
    element,
    fixtureCommand,
  });
  await jsSuccessorStaysInItsCell();
  state = await observe();
  await phase2({
    typedLines,
    call,
    fixtureCommand,
    eventually,
    observe,
    get state() {
      return state;
    },
    set state(value) {
      state = value;
    },
    element,
    fixtureState,
    scrollDirections,
    steps,
    daemonRun,
    stdioCovers,
    wrongWayScroll,
    beforeBackground,
    get fixture() {
      return fixture;
    },
    set fixture(value) {
      fixture = value;
    },
    backgroundStarted,
  });
  await phase3({
    daemonRun,
    steps,
    daemonCovers,
    call,
    app,
    eventually,
    get fixture() {
      return fixture;
    },
    set fixture(value) {
      fixture = value;
    },
    fixtureState,
    verifySecureKeys,
    get state() {
      return state;
    },
    set state(value) {
      state = value;
    },
    observe,
    element,
    clipboardText,
    fixtureCommand,
    scrollDirections,
    directory,
    permissions,
  });
  await phase4({
    daemonRun,
    steps,
    daemonCovers,
    directory,
    get companion() {
      return companion;
    },
    set companion(value) {
      companion = value;
    },
    fixtureBundle,
    root,
    eventually,
    get fixture() {
      return fixture;
    },
    set fixture(value) {
      fixture = value;
    },
    call,
    element,
    fixtureState,
    get restoreApp() {
      return restoreApp;
    },
    set restoreApp(value) {
      restoreApp = value;
    },
    userFront,
    get outcome() {
      return outcome;
    },
    set outcome(value) {
      outcome = value;
    },
  });
} catch (error) {
  failure = error instanceof Error ? error.stack : String(error);
  console.error(failure);
  process.exitCode = 1;
} finally {
  if (foregroundTests && daemonRun && restoreApp)
    await call("macos_activate_app", { app: restoreApp }).catch(() => {});
  companion?.kill();
  fixture?.kill();
  if (fixture) await fixture.exited;
  await client.close();
  if (privateSocket) {
    const { queryWorker } = await import("../src/native.js");
    await queryWorker("shutdown_if_idle", privateSocket).catch(() => {});
  }
  await Bun.write(
    resolve(directory, "result.json"),
    JSON.stringify(
      { outcome, failure, observedAt: new Date().toISOString(), steps },
      null,
      2,
    ),
  );
  console.log(JSON.stringify({ outcome, artifact: directory }));
}
