// Repeat: bun run build && lockf -t 5400 -k ~/Library/Caches/macos-computer-use/e2e-suite.lock bun e2e/blockers.ts
// Drives dist/server.js and this checkout's worker (copied by stageTestWorker; stdio transport)
// against an included fixture app that presents an app-modal alert, an alert sheet, a document
// sheet, an open panel (remote view), a save sheet and a custom modal window. Protection is exercised with a stand-in guard
// app declared protected through MACOS_COMPUTER_USE_EXTRA_PROTECTED_BUNDLE_IDS, and by refusals for real
// system agents that only resolve the process: no real security or permission prompt is raised,
// clicked or answered. Writes artifacts/blockers-<timestamp>/result.json.
import { execFileSync } from "node:child_process";
import { copyFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { productLaunch } from "../scripts/product-entrypoints.js";
import { phase1 } from "./blockers-phase-01.js";
import { phase2 } from "./blockers-phase-02.js";
import {
  recordTypeTextStageDiagnostics,
  verifyTypeTextStageDiagnostics,
} from "./blockers-typing-diagnostics.js";
import {
  assertUserFocusKept,
  type BackgroundApp,
  type FrontmostApp,
  foregroundSkipReason,
  foregroundTests,
  frontmostApp,
} from "./focus-guard.js";
import { privateForegroundPolicy } from "./foreground-policy-file.js";
import { socketPath } from "./socket-dir.js";
import { endFixtureProcesses, stageTestWorker } from "./test-worker.js";

export const root = resolve(import.meta.dir, "..");
export const stamp = new Date().toISOString().replace(/[:.]/g, "-");
export const dir = resolve(root, `artifacts/blockers-${stamp}`);
await mkdir(dir, { recursive: true });
const typeTextDiagnosticDir = resolve(dir, "type-text-prewrite");
await mkdir(typeTextDiagnosticDir, { recursive: true, mode: 0o700 });
export const fixtureId = "dev.novnski.macos-computer-use.fixture.blockers";
export const guardId = `${fixtureId}.guard`;
export const binary = resolve(root, "build/blockers-fixture");
execFileSync(
  "xcrun",
  [
    "swiftc",
    "-swift-version",
    "5",
    "-framework",
    "AppKit",
    "e2e/BlockersFixture.swift",
    "-o",
    binary,
  ],
  { cwd: root, stdio: "pipe" },
);
export async function bundle(name: string, id: string) {
  const contents = resolve(root, `build/${name}.app/Contents`);
  await mkdir(`${contents}/MacOS`, { recursive: true });
  await writeFile(
    `${contents}/Info.plist`,
    `<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>${id}</string><key>CFBundleName</key><string>${name}</string><key>CFBundleExecutable</key><string>blockers-fixture</string><key>CFBundlePackageType</key><string>APPL</string></dict></plist>`,
  );
  await copyFile(binary, `${contents}/MacOS/blockers-fixture`);
  return resolve(root, `build/${name}.app`);
}
// A run that was stopped can leave its fixture behind with a panel open; in the long-lived test
// VM it then answered for the bundle ID and moved on the next suite's display change.
for (const name of ["Blockers Fixture", "Blockers Guard"])
  endFixtureProcesses(resolve(root, `build/${name}.app`));
export const fixtureApp = await bundle("Blockers Fixture", fixtureId);
export const guardApp = await bundle("Blockers Guard", guardId);

export type Result = {
  ok: boolean;
  data?: Record<string, unknown>;
  error?: { code: string; message: string; details?: Record<string, unknown> };
};
export type Blocker = {
  kind: string;
  scope: string;
  ownerBundleId: string;
  ownerPid: number;
  windowId: number | null;
  parentWindowId?: number;
  title: string;
  message: string;
  buttons: string[];
  buttonElementIds?: string[];
  closeButton?: boolean;
  closeButtonElementId?: string;
  blocksTarget: boolean;
  agentMayDismiss: boolean;
  protected: boolean;
  reason: string;
  style?: string;
  remoteService?: { bundleId: string };
  filePanel?: boolean;
  defaultButton?: string;
  cancelButton?: string;
  bounds?: { x: number; y: number; width: number; height: number };
};
export type Element = {
  elementId: string;
  role: string;
  title: string;
  description?: string;
  parent?: string;
  bounds?: { x: number; y: number; width: number; height: number };
};
export type Observation = {
  observationId: string;
  elements: Element[];
  windows: {
    windowId: number;
    bounds: { X: number; Y: number; Width: number; Height: number };
  }[];
  blockers?: Blocker[];
};

export const env = {
  ...process.env,
  MACOS_COMPUTER_USE_WORKER_MODE: "stdio",
  // One stable per-user worker path keeps a single Screen Recording approval for all suites.
  MACOS_COMPUTER_USE_APP_PATH: await stageTestWorker(root),
} as Record<string, string>;
export async function connect(name: string, extra: Record<string, string>) {
  const client = new Client({ name, version: "1" });
  await client.connect(
    new StdioClientTransport({
      ...productLaunch(root, "mcp", { ...env, ...extra }),
      stderr: "pipe",
    }),
  );
  return client;
}
// The guard bundle is protected only for this client's worker; `plain` sees it as an ordinary app.
export const client = await connect("blockers-e2e", {
  MACOS_COMPUTER_USE_EXTRA_PROTECTED_BUNDLE_IDS: guardId,
});
// Rust clients on one socket share one engine, which keeps the first client's configuration.
// Each differently configured client gets its own private engine socket, as each legacy client
// had its own worker.
export const plain = await connect("blockers-e2e-plain", {
  MACOS_COMPUTER_USE_SOCKET_PATH: socketPath("p.sock"),
});
// For this client the fixture counts as System Settings: its sheets are permission decisions,
// except a file chooser and the sheets attached to it (docs/features/tool-loop.md, 11ab).
// Its foreground-only case activates the fixture and sends ⌘⇧G in front, so in foreground mode
// this private engine runs under "always"; the shipped default ("never") stays everywhere else.
export const settingsLike = await connect("blockers-e2e-settings", {
  MACOS_COMPUTER_USE_E2E_TYPE_TEXT_STAGES: "1",
  MACOS_COMPUTER_USE_E2E_TYPE_TEXT_STAGE_FILE: resolve(
    typeTextDiagnosticDir,
    "stages.jsonl",
  ),
  MACOS_COMPUTER_USE_EXTRA_SETTINGS_BUNDLE_IDS: fixtureId,
  MACOS_COMPUTER_USE_SOCKET_PATH: socketPath("s.sock"),
  ...(foregroundTests
    ? {
        MACOS_COMPUTER_USE_FOREGROUND_POLICY_FILE:
          await privateForegroundPolicy(dir),
      }
    : {}),
});

export const steps: Record<string, unknown>[] = [];
export const checks: { name: string; pass: boolean; detail?: unknown }[] = [];
export const check = (name: string, pass: boolean, detail?: unknown) => {
  checks.push({ name, pass, detail });
  if (!pass) console.error(`FAIL ${name} ${JSON.stringify(detail ?? "")}`);
  return pass;
};
export async function call(
  name: string,
  args: Record<string, unknown> = {},
  via = client,
): Promise<Result & { images: number }> {
  const result = await via.callTool({ name, arguments: args });
  // A result without structuredContent (an SDK output-validation error, say) keeps its text.
  const structured = (result.structuredContent ?? {
    ok: !result.isError,
    error: result.isError
      ? {
          code: "no_structured_content",
          message: result.content
            .map((item) => (item.type === "text" ? item.text : item.type))
            .join("\n")
            .slice(0, 2000),
        }
      : undefined,
  }) as Result;
  const images = result.content.filter((item) => item.type === "image");
  steps.push({
    name,
    args,
    client: via === client ? "protected" : "plain",
    result: structured,
    images: images.length,
  });
  for (const image of images)
    if (image.type === "image" && name === "macos_screenshot")
      await writeFile(
        resolve(dir, `screenshot-${steps.length}.png`),
        Buffer.from(image.data, "base64"),
      );
  return { ...structured, images: images.length };
}
export const sleep = (ms: number) =>
  new Promise((done) => setTimeout(done, ms));
export async function until<T>(
  read: () => Promise<T>,
  ok: (value: T) => boolean,
  label: string,
  timeout = 8000,
): Promise<T> {
  const end = Date.now() + timeout;
  for (;;) {
    const value = await read();
    if (ok(value)) return value;
    if (Date.now() > end) throw new Error(`Timed out: ${label}`);
    await sleep(150);
  }
}
export const statePath = resolve(dir, "fixture.json");
export const guardPath = resolve(dir, "guard.json");
export type FixtureState = {
  pid: number;
  mainClicks: number;
  secondClicks: number;
  responses: string[];
  presenting: string[];
  mainWindowNumber: number;
  active: boolean;
  activations?: number;
};
export const state = async (): Promise<FixtureState> =>
  JSON.parse(await readFile(statePath, "utf8").catch(() => "{}"));
export const guardState = async () =>
  JSON.parse(await readFile(guardPath, "utf8").catch(() => "{}")) as {
    pid?: number;
    placed?: boolean;
    activations?: number;
    allowClicks?: number;
    denyClicks?: number;
    active?: boolean;
  };
export const command = (text: string) => writeFile(`${statePath}.cmd`, text);
export function windowOrder() {
  return JSON.parse(
    execFileSync(binary, ["--window-order"], { encoding: "utf8" }),
  ) as { frontmostPid: number; windows: { id: number; pid: number }[] };
}
export async function observe(
  includeBlockers = false,
  windowId?: number,
): Promise<Observation> {
  // Open panels expose a large file browser; read the whole app, not the default 500 nodes.
  const result = await call("macos_observe", {
    app: fixtureId,
    includeBlockers,
    limit: 2000,
    ...(windowId ? { windowId } : {}),
  });
  if (!result.ok) throw new Error(JSON.stringify(result.error));
  return result.data as unknown as Observation;
}
export async function blockers(app?: string, via = client) {
  const result = await call("macos_blockers", app ? { app } : {}, via);
  if (!result.ok) throw new Error(JSON.stringify(result.error));
  return result.data as unknown as { blockers: Blocker[]; blocked: boolean };
}
export let fixturePid = 0;
export const own = (list: Blocker[]) =>
  list.filter((item) => item.ownerPid === fixturePid);
export function button(observation: Observation, title: string) {
  const found = observation.elements.find(
    (item) => item.role === "AXButton" && item.title === title,
  );
  if (!found) throw new Error(`Button ${title} missing from observation`);
  return found;
}
export async function present(
  name: string,
  kind: string,
  // Content the dialog fills in after it appears (an open panel's out-of-process view).
  ready: (blocker: Blocker) => boolean = () => true,
) {
  await command(name);
  await until(state, (value) => value.presenting?.includes(name), name);
  const report = await until(
    () => blockers(fixtureId),
    // AppKit can publish a deferred window to AX before the window server lists it.
    (value) =>
      own(value.blockers).some(
        (item) =>
          item.kind === kind &&
          typeof item.windowId === "number" &&
          ready(item as Blocker),
      ),
    `${name} detected as ${kind}`,
    15000,
  );
  return {
    report,
    blocker: own(report.blockers).find((item) => item.kind === kind) as Blocker,
  };
}
export async function clickElement(title: string, expectError?: string) {
  // The fixture's own buttons are read from their window: a focused open panel's file browser
  // can fill the 2000-node observation before the other windows are reached.
  const fixtureWindows = (await state()) as unknown as {
    mainWindowNumber?: number;
    secondWindowNumber?: number;
  };
  const windowId =
    title === "Second Action"
      ? fixtureWindows.secondWindowNumber
      : title === "Main Action"
        ? fixtureWindows.mainWindowNumber
        : undefined;
  const observation = await observe(false, windowId);
  const target = button(observation, title);
  const result = await call("macos_click", {
    observationId: observation.observationId,
    elementId: target.elementId,
  });
  return {
    result,
    ok: expectError ? result.error?.code === expectError : result.ok,
    observationId: observation.observationId,
    elementId: target.elementId,
  };
}
export async function clickPoint(x: number, y: number) {
  const observation = await observe();
  return call("macos_click", {
    observationId: observation.observationId,
    x,
    y,
  });
}
export async function settle(label: string) {
  await command("dismiss");
  await until(
    state,
    (value) => (value.presenting ?? []).length === 0,
    `${label} dismissed`,
  );
  await until(
    () => blockers(fixtureId),
    (value) => own(value.blockers).length === 0,
    `${label} blockers cleared`,
  );
}
export async function scenario(
  name: string,
  body: () => Promise<void>,
  options: { mayActivate?: boolean } = {},
) {
  try {
    await body();
  } catch (error) {
    check(
      `${name}: completed`,
      false,
      String(error instanceof Error ? error.stack : error),
    );
  } finally {
    await settle(name).catch((error) =>
      check(`${name}: cleanup`, false, String(error)),
    );
    // A foreground-only modal session may activate the fixture: record it and give the
    // foreground back, instead of reporting the expected activation as stolen focus. Only the
    // settings-like engine is granted foreground mode; the others keep the default "never".
    const front = frontmostApp();
    if (options.mayActivate && userFront && front.pid !== userFront.pid) {
      userSwitches.push({ label: name, activatedByModalSession: front });
      await call(
        "macos_activate_app",
        { app: String(userFront.pid) },
        settingsLike,
      ).catch(() => {});
    } else focusKept(name);
  }
}
export let userFront: FrontmostApp | undefined;
export const userSwitches: unknown[] = [];
export let focusTaken = false;
/** Fails only when a test app took the foreground; a user's own app switch is recorded. */
export function focusKept(label: string) {
  if (!userFront) return;
  try {
    const kept = assertUserFocusKept(userFront, label);
    if (kept.userSwitched) {
      userSwitches.push({ label, after: kept.after });
      userFront = kept.after;
    }
  } catch (error) {
    focusTaken = true;
    check(`${label}: no test app took the foreground`, false, String(error));
  }
}

// AppKit modal sessions (NSAlert.runModal, NSOpenPanel.runModal, NSApp.runModal(for:)) can
// activate the fixture, and activation requests must never run while the user works. Those steps
// run only with MACOS_COMPUTER_USE_E2E_FOREGROUND=1 and are otherwise recorded as skipped.
export const foreground = foregroundTests;
export const skipped: { name: string; reason: string }[] = [];
export async function foregroundOnly(name: string, body: () => Promise<void>) {
  if (foreground) return scenario(name, body, { mayActivate: true });
  skipped.push({ name, reason: foregroundSkipReason });
}
export let outcome = "failed";
export let failure: string | undefined;
export let guardPid = 0;
export let fixture: BackgroundApp | undefined;
export let guardRun: BackgroundApp | undefined;
export let frontBefore: FrontmostApp | undefined;
export const opportunistic: Record<string, unknown> = {};
let typeTextDiagnosticPid = 0;
try {
  typeTextDiagnosticPid = await verifyTypeTextStageDiagnostics({
    typeTextDiagnosticDir,
    call,
    settingsLike,
    until,
    check,
  });
  const { rect, before, covered } = await phase1({
    client,
    check,
    call,
    get frontBefore() {
      return frontBefore;
    },
    set frontBefore(value) {
      frontBefore = value;
    },
    get userFront() {
      return userFront;
    },
    set userFront(value) {
      userFront = value;
    },
    get fixture() {
      return fixture;
    },
    set fixture(value) {
      fixture = value;
    },
    fixtureApp,
    statePath,
    dir,
    state,
    get fixturePid() {
      return fixturePid;
    },
    set fixturePid(value) {
      fixturePid = value;
    },
    opportunistic,
    skipped,
    until,
    observe,
    windowOrder,
    blockers,
    fixtureId,
    own,
    foregroundOnly,
    present,
    clickElement,
    clickPoint,
    sleep,
    scenario,
    steps,
    button,
    command,
    settingsLike,
    foreground,
    get guardRun() {
      return guardRun;
    },
    set guardRun(value) {
      guardRun = value;
    },
    guardApp,
    guardPath,
    guardState,
    get guardPid() {
      return guardPid;
    },
    set guardPid(value) {
      guardPid = value;
    },
    guardId,
  });
  await phase2({
    check,
    covered,
    guardId,
    observe,
    button,
    call,
    until,
    state,
    before,
    sleep,
    guardState,
    foreground,
    skipped,
    guardPath,
    blockers,
    fixtureId,
    clickPoint,
    rect,
    plain,
    get outcome() {
      return outcome;
    },
    set outcome(value) {
      outcome = value;
    },
    checks,
  });
} catch (error) {
  failure = error instanceof Error ? error.stack : String(error);
  console.error(failure);
} finally {
  await command("dismiss").catch(() => {});
  const finalFixture = await state().catch(() => undefined);
  const finalGuard = await guardState().catch(() => undefined);
  if (fixturePid)
    check(
      "no activation: the fixture never became active",
      foreground || finalFixture?.activations === 0,
      { activations: finalFixture?.activations },
    );
  if (guardPid)
    check(
      "no activation: the guard never became active",
      foreground || finalGuard?.activations === 0,
      { activations: finalGuard?.activations },
    );
  for (const app of [fixture, guardRun]) {
    app?.kill();
    if (app) await Promise.race([app.exited, sleep(3000)]);
  }
  // Never activate anything to "restore" focus: no test app may have taken it.
  focusKept("blockers E2E");
  if (frontBefore)
    check("no activation: no test app took the foreground", !focusTaken, {
      before: frontBefore,
      after: frontmostApp(),
      userSwitches,
    });
  await client.callTool({ name: "turn_ended", arguments: {} }).catch(() => {});
  await plain.callTool({ name: "turn_ended", arguments: {} }).catch(() => {});
  await settingsLike
    .callTool({ name: "turn_ended", arguments: {} })
    .catch(() => {});
  await recordTypeTextStageDiagnostics({
    typeTextDiagnosticDir,
    pid: typeTextDiagnosticPid,
    steps,
    sleep,
  });
  await client.close();
  await plain.close();
  await settingsLike.close();
  const passed = checks.filter((item) => item.pass).length;
  const failed = checks.length - passed;
  if (failed || failure) outcome = "failed";
  await writeFile(
    resolve(dir, "result.json"),
    JSON.stringify(
      {
        outcome,
        failure,
        passed,
        failed,
        observedAt: new Date().toISOString(),
        environment: {
          macOS: execFileSync("sw_vers", ["-productVersion"], {
            encoding: "utf8",
          }).trim(),
          arch: process.arch,
        },
        foreground,
        frontmost: { before: frontBefore, userSwitches },
        skipped,
        checks,
        opportunistic,
        steps,
      },
      null,
      2,
    ),
  );
  console.log(
    JSON.stringify({
      outcome,
      passed,
      failed,
      skipped: skipped.length,
      artifact: dir,
    }),
  );
  process.exitCode = outcome === "passed" ? 0 : 1;
}
