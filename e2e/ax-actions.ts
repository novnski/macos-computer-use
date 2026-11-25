// Run in the reusable macOS VM via the ax-actions suite. The result.json receipt and
// decoded menu-action.png capture record native fixture effects and image geometry.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { productLaunch } from "../scripts/product-entrypoints.js";
import { queryWorker } from "../src/native.js";
import { phase1 } from "./ax-actions-phase-01.js";
import { phase2 } from "./ax-actions-phase-02.js";
import { phase3 } from "./ax-actions-phase-03.js";
import {
  assertUserFocusKept,
  type FrontmostApp,
  foregroundTests,
  frontmostApp,
} from "./focus-guard.js";
import { socketPath } from "./socket-dir.js";
import { stageTestWorker } from "./test-worker.js";

assert.equal(
  process.env.MACOS_COMPUTER_USE_E2E_VM,
  "1",
  "VM-only AX actions suite",
);
assert.equal(
  execFileSync("/usr/sbin/sysctl", ["-n", "kern.hv_vmm_present"], {
    encoding: "utf8",
  }).trim(),
  "1",
  "AX actions require a guest",
);
export const root = resolve(import.meta.dir, "..");
export const dir = resolve(
  root,
  `artifacts/ax-actions-${new Date().toISOString().replace(/[:.]/g, "-")}`,
);
await mkdir(dir, { recursive: true });
// A private worker: its own socket and launch lock.
export const socket = socketPath();
// One stable executable path keeps the user's single Screen Recording approval (e2e/test-worker.ts).
export const workerApp = await stageTestWorker(root);
export const fixtureApp = resolve(root, "build/AX Actions Fixture.app");
export const statePath = resolve(dir, "fixture-state.json");
export const probe = resolve(dir, "ax-menu-probe");

await mkdir(`${fixtureApp}/Contents/MacOS`, { recursive: true });
await writeFile(
  `${fixtureApp}/Contents/Info.plist`,
  `<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>dev.novnski.macos-computer-use.fixture.ax-actions</string><key>CFBundleName</key><string>AX Actions Fixture</string><key>CFBundleExecutable</key><string>ax-actions-fixture</string><key>CFBundlePackageType</key><string>APPL</string></dict></plist>`,
);
for (const [source, output] of [
  [
    "e2e/AXActionsFixture.swift",
    `${fixtureApp}/Contents/MacOS/ax-actions-fixture`,
  ],
  ["e2e/AXMenuProbe.swift", probe],
] as const)
  execFileSync(
    "xcrun",
    [
      "swiftc",
      "-swift-version",
      "5",
      "-framework",
      "AppKit",
      source,
      "-o",
      output,
    ],
    { cwd: root, stdio: "pipe" },
  );

export type Element = {
  elementId: string;
  role: string;
  title: string;
  value: string;
  description: string;
  actions: string[];
  bounds?: { x: number; y: number; width: number; height: number };
};
export type Observation = { observationId: string; elements: Element[] };
export type ScrollState = {
  x: number;
  y: number;
  visibleWidth: number;
  visibleHeight: number;
  documentWidth: number;
  documentHeight: number;
  flipped: boolean;
};
export type FixtureState = {
  pid: number;
  active: boolean;
  field: string;
  fieldClicks: number;
  fieldFocused: boolean;
  tracking: boolean;
  scroll: ScrollState;
  plain: ScrollState;
  invocations: { name: string; active: boolean; keyWindow: boolean }[];
  menuEvents: { event: string; menu?: string }[];
  keyEvents: { keyCode: number; type: number; t: number }[];
};
export type ScrollReport = {
  strategy?: string;
  revealed?: boolean;
  attempts?: unknown;
  achieved?: unknown;
  withinTolerance?: boolean;
  moved?: boolean;
  directionMatched?: boolean;
  deltaPoints?: number;
  axErrors?: unknown;
  after: { visibleRect?: unknown; vertical: { offset: number } };
};
export type Reply = {
  ok: boolean;
  data?: Record<string, unknown>;
  error?: { code: string; message: string };
};

export const checks: {
  name: string;
  ok: boolean;
  detail?: unknown;
  error?: string;
}[] = [];
export const calls: Record<string, unknown>[] = [];
export const scrollTable: Record<string, unknown>[] = [];
export const menuTable: Record<string, unknown>[] = [];
export async function check(name: string, body: () => Promise<unknown>) {
  try {
    checks.push({ name, ok: true, detail: await body() });
  } catch (error) {
    checks.push({
      name,
      ok: false,
      error:
        error instanceof Error ? (error.stack ?? error.message) : String(error),
    });
  }
}
export const state = async (): Promise<FixtureState> =>
  JSON.parse(await readFile(statePath, "utf8"));
export async function until<T>(
  read: () => Promise<T>,
  matches: (value: T) => boolean,
  label: string,
  ms = 5000,
): Promise<T> {
  const end = Date.now() + ms;
  let value = await read();
  while (!matches(value)) {
    if (Date.now() > end)
      throw new Error(`Timed out: ${label}: ${JSON.stringify(value)}`);
    await Bun.sleep(50);
    value = await read();
  }
  return value;
}
export const fixtureCommand = async (text: string) => {
  await writeFile(`${statePath}.cmd`, text);
  await Bun.sleep(400);
};

export const client = new Client({ name: "ax-actions-e2e", version: "0.1.0" });
export const transport = new StdioClientTransport({
  ...productLaunch(root, "mcp", {
    ...process.env,
    MACOS_COMPUTER_USE_APP_PATH: workerApp,
    MACOS_COMPUTER_USE_SOCKET_PATH: socket,
    MACOS_COMPUTER_USE_WORKER_MODE: "daemon",
  } as Record<string, string>),
  stderr: "pipe",
});
export async function call(name: string, args: Record<string, unknown> = {}) {
  const result = await client.callTool({ name, arguments: args });
  const reply = (result.structuredContent as Reply | undefined) ?? {
    ok: !result.isError,
    data: { content: result.content },
  };
  calls.push({ name, args, ok: reply.ok, error: reply.error });
  return reply;
}
export async function ok(name: string, args: Record<string, unknown> = {}) {
  const reply = await call(name, args);
  assert.equal(reply.ok, true, JSON.stringify(reply.error ?? reply));
  return reply.data ?? {};
}
export async function refused(
  name: string,
  args: Record<string, unknown>,
  code: string,
) {
  const reply = await call(name, args);
  assert.equal(reply.ok, false, `expected ${code}, got success`);
  assert.equal(reply.error?.code, code, JSON.stringify(reply.error));
  return reply.error;
}

/** Another MCP client: a session of its own, which has looked at nothing yet. */
export async function connectSession(
  name: string,
  extraEnv: Record<string, string> = {},
) {
  const other = new Client({ name, version: "0.1.0" });
  await other.connect(
    new StdioClientTransport({
      ...productLaunch(root, "mcp", {
        ...process.env,
        MACOS_COMPUTER_USE_APP_PATH: workerApp,
        MACOS_COMPUTER_USE_SOCKET_PATH: socket,
        MACOS_COMPUTER_USE_WORKER_MODE: "daemon",
        ...extraEnv,
      } as Record<string, string>),
      stderr: "pipe",
    }),
  );
  return other;
}
export async function callOn(
  session: Client,
  name: string,
  args: Record<string, unknown> = {},
) {
  const result = await session.callTool({ name, arguments: args });
  const reply = (result.structuredContent as Reply | undefined) ?? {
    ok: !result.isError,
    data: { content: result.content },
  };
  calls.push({ name, args, ok: reply.ok, error: reply.error });
  return reply;
}

export let fixturePid = 0;
export let passed = false;
export let blocked: string | undefined;
export let baseline: Record<string, unknown> = {};
export let suiteStart: Record<string, unknown> = {};
// Foreground-class steps (anything that opens menu tracking or changes the target's windows) run
// only with MACOS_COMPUTER_USE_E2E_FOREGROUND=1, and are reported as skipped otherwise.
export const foregroundAllowed = foregroundTests;
export const skipped: string[] = [];
// The user's frontmost app before the suite; a test app taking it fails the run.
export const userFront: FrontmostApp = frontmostApp();
export const focusRecords: Record<string, unknown>[] = [];
export async function focusKept(section: string) {
  await check(`user focus kept after ${section}`, async () => {
    const result = assertUserFocusKept(userFront, section);
    focusRecords.push({ section, ...result });
    return result;
  });
}
export const started = Date.now();
export const app = () => String(fixturePid);
export const observe = async () =>
  (await ok("macos_observe", { app: app() })) as unknown as Observation;
export function find(
  observation: Observation,
  predicate: (item: Element) => boolean,
  label: string,
) {
  const found = observation.elements.find(predicate);
  assert.ok(found, `missing ${label}`);
  return found;
}
export const area = (o: Observation, name: string) =>
  find(
    o,
    (item) => item.role === "AXScrollArea" && item.description === name,
    name,
  );
export const label = (o: Observation, text: string) =>
  find(o, (item) => item.role === "AXStaticText" && item.value === text, text);
export const inside = (
  inner: NonNullable<Element["bounds"]>,
  outer: NonNullable<Element["bounds"]>,
) =>
  inner.x >= outer.x - 1 &&
  inner.y >= outer.y - 1 &&
  inner.x + inner.width <= outer.x + outer.width + 1 &&
  inner.y + inner.height <= outer.y + outer.height + 1;
export async function invocationsSince(count: number) {
  return (await state()).invocations.slice(count);
}
export async function resetScroll(which: "rows" | "plain", x = 0, y = 0) {
  await fixtureCommand(`scroll ${x} ${y}${which === "plain" ? " plain" : ""}`);
  await until(
    state,
    (s) => {
      const g = which === "plain" ? s.plain : s.scroll;
      return Math.abs(g.x - x) < 0.5 && Math.abs(g.y - y) < 0.5;
    },
    "scroll reset",
  );
}

try {
  const { upperKeyShortcut } = await phase1({
    client,
    transport,
    ok,
    get suiteStart() {
      return suiteStart;
    },
    set suiteStart(value) {
      suiteStart = value;
    },
    get blocked() {
      return blocked;
    },
    set blocked(value) {
      blocked = value;
    },
    get fixturePid() {
      return fixturePid;
    },
    set fixturePid(value) {
      fixturePid = value;
    },
    fixtureApp,
    statePath,
    state,
    focusKept,
    get baseline() {
      return baseline;
    },
    set baseline(value) {
      baseline = value;
    },
    checks,
    check,
    observe,
    area,
    scrollTable,
    resetScroll,
    label,
    refused,
    inside,
    invocationsSince,
    call,
    until,
    find,
    app,
    dir,
    fixtureCommand,
    menuTable,
  });
  const { ranAfter } = await phase2({
    check,
    state,
    observe,
    refused,
    ok,
    upperKeyShortcut,
    menuTable,
    focusKept,
    until,
    invocationsSince,
    app,
    connectSession,
    callOn,
    fixtureCommand,
    call,
    find,
  });
  await phase3({
    check,
    fixtureCommand,
    state,
    refused,
    app,
    invocationsSince,
    observe,
    find,
    call,
    callOn,
    connectSession,
    ok,
    ranAfter,
    foregroundAllowed,
    skipped,
    dir,
    root,
    socket,
    workerApp,
    until,
    focusKept,
    probe,
    get fixturePid() {
      return fixturePid;
    },
    set fixturePid(value) {
      fixturePid = value;
    },
    statePath,
    menuTable,
    started,
    get baseline() {
      return baseline;
    },
    set baseline(value) {
      baseline = value;
    },
    get suiteStart() {
      return suiteStart;
    },
    set suiteStart(value) {
      suiteStart = value;
    },
    userFront,
    get passed() {
      return passed;
    },
    set passed(value) {
      passed = value;
    },
    checks,
  });
} catch (error) {
  checks.push({
    name: "suite",
    ok: false,
    error:
      error instanceof Error ? (error.stack ?? error.message) : String(error),
  });
} finally {
  await call("turn_ended").catch(() => undefined);
  await client.close().catch(() => undefined);
  if (fixturePid > 0) {
    try {
      const command = execFileSync(
        "ps",
        ["-p", String(fixturePid), "-o", "command="],
        { encoding: "utf8" },
      );
      if (command.includes(fixtureApp) && command.includes(dir))
        process.kill(fixturePid, "SIGTERM");
    } catch {}
  }
  const shutdown = await queryWorker("shutdown_if_idle", socket).catch(
    (error) => String(error),
  );
  await Bun.sleep(300);
  const counts = {
    passed: checks.filter((item) => item.ok).length,
    failed: checks.filter((item) => !item.ok).length,
  };
  const os = execFileSync("sw_vers", ["-productVersion"], {
    encoding: "utf8",
  }).trim();
  await writeFile(
    resolve(dir, "result.json"),
    JSON.stringify(
      {
        passed,
        blocked,
        counts,
        skipped,
        foregroundAllowed,
        focus: { user: userFront, records: focusRecords },
        environment: { macOS: os, worker: workerApp, fixture: fixtureApp },
        scrollTable,
        menuTable,
        checks,
        calls,
        shutdown,
      },
      null,
      2,
    ),
  );
  console.log(
    JSON.stringify({
      passed,
      blocked,
      counts,
      skipped,
      artifact: resolve(dir, "result.json"),
    }),
  );
  process.exit(passed ? 0 : 1);
}
