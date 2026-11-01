// Interface: settings store, block lists as no-prompt refusals, the 5B cursor, the window shadow,
// the 6C menu, the Settings window and the Timeline overview (docs/features/interface.md). The
// worker runs as a private test daemon whose settings live in its own defaults domain
// (…worker.e2e); fixtures launch in the background and move their own windows from a control
// file, the way a user handles an app. Nothing activates an app and no window takes focus.
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { appendFile, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { productLaunch } from "../scripts/product-entrypoints.js";
import { NativeWorker, queryWorker } from "../src/native.js";
import {
  assertUserFocusKept,
  type BackgroundApp,
  frontmostApp,
  launchInBackground,
} from "./focus-guard.js";
import { scenario1 } from "./interface-case-01-settings-defaults-and-read-only-access.js";
import { scenario2 } from "./interface-case-02-5b-cursor-window-shadow-and-the-6c-menu.js";
import { scenario3 } from "./interface-case-03-the-shadow-follows-the-window-as-the-user-handles-it.js";
import { scenario4 } from "./interface-case-04-cursor-and-shadow-settings-are-honored.js";
import { scenario5 } from "./interface-case-05-menu-bar-icon-visibility-setting.js";
import { scenario6 } from "./interface-case-06-blocked-apps-are-refused-without-a-prompt.js";
import { scenario7 } from "./interface-case-07-settings-window-opens-behind-on-the-right-page-and-closes.js";
import { scenario8 } from "./interface-case-08-timeline-overview.js";
import { startPromptWatch } from "./prompt-watch.js";
import { signForTests } from "./sign.js";
import { socketPath } from "./socket-dir.js";
import {
  endFixtureProcesses,
  removeStoppedSocket,
  stageTestWorker,
} from "./test-worker.js";

export const root = resolve(import.meta.dir, "..");
await stageTestWorker(root);
export const stamp = new Date().toISOString().replace(/[:.]/g, "-");
export const directory = resolve(root, `artifacts/interface-${stamp}`);
await mkdir(directory, { recursive: true });
// Proof of what reached the screen (e2e/prompt-watch.ts), started before any fixture or worker: the
// window shadow must read as a decoration, and the only large worker windows are the Settings and
// Timeline windows this suite opens itself.
export const watch = await startPromptWatch(root, [
  "dev.novnski.macos-computer-use.worker",
]);
export let watchStopped = false;
export let suiteWindowsFrom = 0;
// This run's private worker socket (e2e/socket-dir.ts).
export const socket = socketPath();
process.env.MACOS_COMPUTER_USE_SOCKET_PATH = socket;
process.env.MACOS_COMPUTER_USE_WORKER_MODE = "daemon";
export const domain = "dev.novnski.macos-computer-use.worker.e2e";
export const userFront = frontmostApp();

export type Check = {
  name: string;
  ok: boolean;
  details?: unknown;
  at: string;
};
export const checks: Check[] = [];
export const records: Record<string, unknown> = {};
export function check(name: string, ok: boolean, details?: unknown) {
  checks.push({ name, ok, details, at: new Date().toISOString() });
  process.stdout.write(`${ok ? "pass" : "FAIL"} ${name}\n`);
}
export async function step(name: string, body: () => Promise<void>) {
  try {
    await body();
  } catch (error) {
    check(`${name} (threw)`, false, {
      error: error instanceof Error ? error.stack : String(error),
    });
  }
}
export const sleep = (ms: number) =>
  new Promise((done) => setTimeout(done, ms));
export async function until<T>(
  read: () => Promise<T>,
  done: (value: T) => boolean,
  timeoutMs = 4000,
): Promise<{ value: T; ok: boolean }> {
  const deadline = Date.now() + timeoutMs;
  let value = await read();
  while (!done(value) && Date.now() < deadline) {
    await sleep(150);
    value = await read();
  }
  return { value, ok: done(value) };
}

// The test settings domain: cleared on every exit path; the user's own domain is never touched.
export const fixtureDir = resolve(root, "build/interface-fixtures");
export const deleteDomain = () => {
  try {
    execFileSync("defaults", ["delete", domain], { stdio: "pipe" });
  } catch {}
};
process.on("exit", () => {
  deleteDomain();
  endFixtureProcesses(fixtureDir);
});
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const)
  process.on(signal, () => process.exit(130));

/** Merges `values` into InterfaceSettings in the test domain (as the Settings window would). */
export async function writeSettings(values: Record<string, unknown>) {
  let current: Record<string, unknown> = {};
  try {
    const xml = execFileSync("defaults", ["export", domain, "-"], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    current = JSON.parse(
      execFileSync("plutil", ["-convert", "json", "-o", "-", "-"], {
        input: xml,
      }).toString(),
    );
  } catch {}
  const settings = {
    ...((current.InterfaceSettings as Record<string, unknown>) ?? {}),
    ...values,
  };
  const json = resolve(directory, "domain.json");
  const plist = resolve(directory, "domain.plist");
  await writeFile(
    json,
    JSON.stringify({ ...current, InterfaceSettings: settings }),
  );
  execFileSync("plutil", ["-convert", "xml1", "-o", plist, json]);
  execFileSync("defaults", ["import", domain, plist]);
  // A read that finds the worker's copy over a second old refreshes it in the background (never on
  // the request), so poll the settings the worker reports until they show the change.
  await sleep(1100);
  const key = (item: unknown) =>
    typeof item === "object" && item ? (item as { key?: unknown }).key : item;
  const same = (have: unknown, want: unknown) =>
    Array.isArray(want)
      ? Array.isArray(have) &&
        JSON.stringify(have.map(key)) === JSON.stringify(want.map(key))
      : have === want;
  const applied = await until(feedback, (state) =>
    Object.entries(values).every(([name, want]) =>
      same(state.settings?.[name], want),
    ),
  );
  if (!applied.ok)
    throw new Error(
      `the worker did not apply ${JSON.stringify(values)}: ${JSON.stringify(applied.value.settings)}`,
    );
}

// Fixtures: one binary in several bundles.
await rm(fixtureDir, { recursive: true, force: true });
await mkdir(fixtureDir, { recursive: true });
export const binary = resolve(fixtureDir, "interface-fixture");
execFileSync(
  "xcrun",
  [
    "swiftc",
    "-swift-version",
    "5",
    "-framework",
    "AppKit",
    "e2e/InterfaceFixture.swift",
    "-o",
    binary,
  ],
  { cwd: root, stdio: "inherit" },
);
export const roles = {
  target: {
    id: "dev.novnski.macos-computer-use.fixture.interface",
    name: "Interface Target",
    extra: "",
  },
  blocked: {
    id: "dev.novnski.macos-computer-use.fixture.blocked",
    name: "Interface Blocked",
    extra: "",
  },
  finance: {
    id: "dev.novnski.macos-computer-use.fixture.finance",
    name: "Interface Finance",
    extra:
      "<key>LSApplicationCategoryType</key><string>public.app-category.finance</string>",
  },
} as const;
export type Role = keyof typeof roles;
export type FixtureState = {
  pid: number;
  presses: number;
  handled: number;
  windowNumber: number;
  coverNumber: number;
  coverVisible: boolean;
  miniaturized: boolean;
  visible: boolean;
  frame: { x: number; y: number; width: number; height: number };
};
export const apps: Partial<Record<Role, BackgroundApp>> = {};
export const statePath = (role: Role) =>
  resolve(directory, `fixture-${role}.json`);
export const controlPath = (role: Role) =>
  resolve(directory, `control-${role}.txt`);
export const fixtureState = async (role: Role) =>
  JSON.parse(await readFile(statePath(role), "utf8")) as FixtureState;
export let commands = 0;
/** Sends a numbered command to a fixture and waits until it has handled it. */
export async function command(role: Role, line: string) {
  commands += 1;
  await appendFile(controlPath(role), `${commands} ${line}\n`);
  await until(
    () => fixtureState(role),
    (state) => state.handled >= commands,
    3000,
  );
  await sleep(150);
}
for (const [role, spec] of Object.entries(roles) as [
  Role,
  (typeof roles)[Role],
][]) {
  const app = resolve(fixtureDir, `${spec.name}.app`);
  await mkdir(resolve(app, "Contents/MacOS"), { recursive: true });
  await writeFile(
    resolve(app, "Contents/Info.plist"),
    `<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>${spec.id}</string><key>CFBundleName</key><string>${spec.name}</string><key>CFBundleExecutable</key><string>interface-fixture</string><key>CFBundlePackageType</key><string>APPL</string><key>NSHighResolutionCapable</key><true/>${spec.extra}</dict></plist>`,
  );
  execFileSync("cp", [
    binary,
    resolve(app, "Contents/MacOS/interface-fixture"),
  ]);
  signForTests(app);
  await writeFile(controlPath(role), "");
  await rm(statePath(role), { force: true });
  apps[role] = await launchInBackground(
    app,
    [statePath(role), controlPath(role)],
    async () =>
      existsSync(statePath(role)) ? (await fixtureState(role)).pid : undefined,
  );
}
deleteDomain();

// One MCP client: its name labels the cursor; a direct worker connection reads feedback.
export const client = new Client({ name: "Interface Agent", version: "1" }, {});
await client.connect(
  new StdioClientTransport({
    ...productLaunch(
      root,
      "mcp",
      Object.fromEntries(
        Object.entries(process.env).filter(
          (entry): entry is [string, string] => entry[1] !== undefined,
        ),
      ),
    ),
    stderr: "pipe",
  }),
);
export type Result = {
  ok: boolean;
  data: Record<string, unknown>;
  error?: { code: string; message: string; details?: Record<string, unknown> };
};
export async function call(
  tool: string,
  args: Record<string, unknown> = {},
): Promise<Result> {
  const result = await client.callTool({ name: tool, arguments: args });
  const structured = result.structuredContent as Partial<Result> | undefined;
  return {
    ok: !result.isError,
    data: structured?.data ?? {},
    error: structured?.error,
  };
}
export type Element = { elementId: string; title?: string; role?: string };
export async function press(role: Role) {
  const observed = await until(
    () => call("macos_observe", { app: roles[role].id }),
    (value) =>
      ((value.data.elements as Element[]) ?? []).some(
        (item) => item.title === "Press",
      ),
    4000,
  );
  const elements = (observed.value.data.elements as Element[]) ?? [];
  const button = elements.find((item) => item.title === "Press");
  if (!button)
    throw new Error(
      `no Press button in ${role}: ${JSON.stringify(observed.value.error ?? {})}`,
    );
  return call("macos_click", {
    observationId: observed.value.data.observationId,
    elementId: button.elementId,
    summary: `Presses the button in ${roles[role].name}`,
  });
}
export const native = new NativeWorker();
export type Shadow = {
  visible: boolean;
  directlyBelowTarget?: boolean;
  targetWindowId?: number;
  targetBounds?: number[];
};
export type Cursor = {
  label: string;
  scale: number;
  visible: boolean;
  targetWindowId?: number;
  shadow: Shadow;
};
export type MenuRow = {
  title: string;
  enabled: boolean;
  sectionHeader?: boolean;
  subtitle?: string;
  customView?: boolean;
  submenu?: MenuRow[];
};
export async function feedback() {
  return (await native.request("feedback")) as {
    statusItemVisible: boolean;
    settings: Record<string, unknown>;
    cursors: Cursor[];
    menu: MenuRow[];
  };
}
export const agentCursor = async () =>
  (await feedback()).cursors.find((cursor) =>
    cursor.label.startsWith("Interface Agent"),
  );
export const near = (
  bounds: number[] | undefined,
  frame: FixtureState["frame"],
) =>
  !!bounds &&
  Math.abs(bounds[0] - frame.x) < 2 &&
  Math.abs(bounds[1] - frame.y) < 2 &&
  Math.abs(bounds[2] - frame.width) < 2 &&
  Math.abs(bounds[3] - frame.height) < 2;

export let outcome = "failed";
try {
  await step("settings defaults and read-only access", async () =>
    scenario1({ call, feedback, records, check, native }),
  );

  await step("5B cursor, window shadow and the 6C menu", async () =>
    scenario2({
      press,
      check,
      fixtureState,
      until,
      agentCursor,
      records,
      near,
      feedback,
      roles,
    }),
  );

  await step("the shadow follows the window as the user handles it", async () =>
    scenario3({
      command,
      fixtureState,
      until,
      agentCursor,
      near,
      check,
      sleep,
      press,
    }),
  );

  await step("cursor and shadow settings are honored", async () =>
    scenario4({
      writeSettings,
      press,
      until,
      agentCursor,
      records,
      check,
      roles,
    }),
  );

  await step("menu-bar icon visibility setting", async () =>
    scenario5({ call, until, feedback, check, writeSettings }),
  );

  await step("blocked apps are refused without a prompt", async () =>
    scenario6({ fixtureState, writeSettings, roles, call, records, check }),
  );

  await step(
    "Settings window opens behind, on the right page, and closes",
    async () =>
      scenario7({
        get suiteWindowsFrom() {
          return suiteWindowsFrom;
        },
        set suiteWindowsFrom(value) {
          suiteWindowsFrom = value;
        },
        native,
        check,
      }),
  );

  await step("Timeline overview", async () =>
    scenario8({ native, records, check }),
  );

  const focus = assertUserFocusKept(userFront, "interface suite");
  records.focus = focus;
  check("the user's frontmost app was kept", true, focus);
  const seen = await watch.stop();
  watchStopped = true;
  records.screen = seen;
  check("the screen watcher ran for the whole suite", seen.started);
  check(
    "no permission or security window appeared",
    seen.prompts.length === 0,
    seen.prompts,
  );
  const shadows = seen.otherWindows.filter(
    (row) => row.layer === 0 && row.sharing === 0 && row.width >= 300,
  );
  check(
    "the window shadow reads as a decoration (sharing state none), not a setup window",
    shadows.length > 0,
    { shadows, setup: seen.setupWindows },
  );
  const unexpected = seen.setupWindows.filter(
    (row) => !(suiteWindowsFrom && Date.parse(row.at) >= suiteWindowsFrom),
  );
  check(
    "no worker window appeared except the Settings and Timeline windows the suite opened",
    unexpected.length === 0,
    seen.setupWindows,
  );
  outcome = checks.every((entry) => entry.ok) ? "passed" : "failed";
} catch (error) {
  check("suite (threw)", false, {
    error: error instanceof Error ? error.stack : String(error),
  });
} finally {
  if (!watchStopped) await watch.stop().catch(() => undefined);
  await client.close().catch(() => {});
  native.close();
  await queryWorker("shutdown_if_idle", socket).catch(() => {});
  await removeStoppedSocket(
    socket,
    () => queryWorker("permissions", socket),
    5000,
  ).catch(() => false);
  for (const app of Object.values(apps)) app?.kill();
  records.endedFixtures = endFixtureProcesses(fixtureDir);
  deleteDomain();
  const passed = checks.filter((entry) => entry.ok).length;
  const failed = checks.length - passed;
  await writeFile(
    resolve(directory, "result.json"),
    JSON.stringify({ outcome, passed, failed, checks, records }, null, 2),
  );
  process.stdout.write(
    `${outcome}: ${passed} passed, ${failed} failed. ${directory}/result.json\n`,
  );
  process.exit(outcome === "passed" ? 0 : 1);
}
