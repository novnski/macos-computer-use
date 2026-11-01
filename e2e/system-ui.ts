// System UI E2E: status items, menus, background-app inventory, read-only notifications and Dock.
// Repeat (background-only steps):
//   bun run build && lockf -t 5400 -k ~/Library/Caches/macos-computer-use/e2e-suite.lock bun e2e/system-ui.ts
// Opening a status-item menu starts menu tracking that receives the user's keyboard and mouse
// input, so every step that opens a menu runs only with MACOS_COMPUTER_USE_E2E_FOREGROUND=1 and is
// otherwise recorded as skipped. Drives the real MCP server and a private daemon worker staged by
// stageTestWorker. Only the included accessory fixture's status items are pressed; real system
// extras, the Dock and notifications are enumerated read-only. No app is activated.
// Writes artifacts/system-ui-<timestamp>/result.json.
import { spawnSync } from "node:child_process";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { productLaunch } from "../scripts/product-entrypoints.js";
import {
  assertUserFocusKept,
  foregroundSkipReason,
  foregroundTests,
  frontmostApp,
} from "./focus-guard.js";
import { socketPath } from "./socket-dir.js";
import { phase1 } from "./system-ui-phase-01.js";
import { phase2 } from "./system-ui-phase-02.js";
import { phase3 } from "./system-ui-phase-03.js";
import { phase4 } from "./system-ui-phase-04.js";
import { endFixtureProcesses, stageTestWorker } from "./test-worker.js";

export const root = resolve(import.meta.dir, "..");
export const dir = resolve(
  root,
  `artifacts/system-ui-${new Date().toISOString().replace(/[:.]/g, "-")}`,
);
await mkdir(dir, { recursive: true });
export const foreground = foregroundTests;
// The user's frontmost app before anything starts; a test app must never take it.
export const userFront = frontmostApp();
export const fixtureId = "dev.novnski.macos-computer-use.fixture.system-ui";
export const fixtureApp = resolve(
  root,
  "build/macOS Computer Use System UI Fixture.app",
);
await mkdir(`${fixtureApp}/Contents/MacOS`, { recursive: true });
await writeFile(
  `${fixtureApp}/Contents/Info.plist`,
  `<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>${fixtureId}</string><key>CFBundleName</key><string>macOS Computer Use System UI Fixture</string><key>CFBundleExecutable</key><string>system-ui-fixture</string><key>CFBundlePackageType</key><string>APPL</string><key>LSUIElement</key><true/></dict></plist>`,
);
export const compile = spawnSync(
  "xcrun",
  [
    "swiftc",
    "-swift-version",
    "5",
    "-framework",
    "AppKit",
    "e2e/SystemUIFixture.swift",
    "-o",
    `${fixtureApp}/Contents/MacOS/system-ui-fixture`,
  ],
  { cwd: root, encoding: "utf8" },
);
await writeFile(resolve(dir, "compile.log"), compile.stdout + compile.stderr);
if (compile.status !== 0) throw new Error(`Fixture compile failed; see ${dir}`);
export const injector = resolve(dir, "external-input");
export const menuControl = resolve(dir, "menu-control");
for (const [source, output] of [
  ["e2e/ExternalInput.swift", injector],
  ["e2e/MenuControl.swift", menuControl],
]) {
  const helper = spawnSync(
    "xcrun",
    ["swiftc", "-O", "-framework", "AppKit", source, "-o", output],
    { cwd: root, encoding: "utf8" },
  );
  if (helper.status !== 0)
    throw new Error(`${source} compile failed: ${helper.stderr}`);
}

process.env.MACOS_COMPUTER_USE_APP_PATH = await stageTestWorker(root);
// A private worker socket.
process.env.MACOS_COMPUTER_USE_SOCKET_PATH = socketPath();
process.env.MACOS_COMPUTER_USE_WORKER_MODE = "daemon";
export const { NativeWorker, queryWorker } = await import("../src/native.js");
export const control = new NativeWorker();
export const client = new Client({ name: "system-ui-e2e", version: "1" });
await client.connect(
  new StdioClientTransport({
    ...productLaunch(root, "mcp", process.env as Record<string, string>),
    stderr: "pipe",
  }),
);

export type Structured = {
  ok: boolean;
  data?: Record<string, unknown>;
  error?: { code: string; message: string };
};
export type Extra = {
  itemId: string;
  owner: { pid: number; bundleId: string; name: string; kind: string };
  role: string;
  title: string;
  description: string;
  identifier: string;
  frame?: { x: number; y: number; width: number; height: number };
  display: { displayId: number; isMain: boolean } | null;
  visible: boolean;
  hasAttachedMenu: boolean | null;
  actions: string[];
  isMacOSComputerUse?: boolean;
  attachedMenu?: MenuRow[];
};
export type MenuRow = {
  title: string;
  enabled: boolean;
  separator?: boolean;
  submenu?: MenuRow[];
};
export type FixtureState = {
  pid: number;
  selections: { title: string; menuOpen: boolean; active: boolean }[];
  buttonPresses: number;
  menuOpens: number;
  menuCloses: number;
  menuOpen: boolean;
  activations: number;
  isActive: boolean;
  statusItemsVisible: boolean[];
  slowPending?: boolean;
};

export const records: Record<string, unknown>[] = [];
export const checks: { name: string; passed: boolean; detail?: unknown }[] = [];
export const skipped: Record<string, string> = {
  fixtureNotification:
    "Posting a notification needs the fixture bundle's notification authorization, which shows a system permission prompt; the suite never triggers or clicks permission dialogs. Notification enumeration is verified for shape against the live Notification Center only.",
};
export const foregroundReason = `${foregroundSkipReason} (opens a status-item menu: system menu tracking receives the user's keyboard and mouse input)`;
export function expect(name: string, passed: boolean, detail?: unknown) {
  checks.push({ name, passed, ...(detail === undefined ? {} : { detail }) });
  if (!passed) console.error(`FAIL ${name}: ${JSON.stringify(detail)}`);
  return passed;
}
export async function call(name: string, args: Record<string, unknown> = {}) {
  const result = await client.callTool({ name, arguments: args });
  const output = result.structuredContent as Structured | undefined;
  records.push({ name, args, output: output ?? result.content });
  return { result, output, data: output?.data ?? {} };
}
export async function ok(name: string, args: Record<string, unknown> = {}) {
  const { result, output, data } = await call(name, args);
  if (result.isError || !output?.ok)
    throw new Error(
      `${name} failed: ${JSON.stringify(output?.error ?? result.content)}`,
    );
  return data;
}
export async function refused(
  label: string,
  name: string,
  args: Record<string, unknown>,
  code: string,
) {
  const { output } = await call(name, args);
  expect(label, output?.error?.code === code, output?.error ?? output);
  return output?.error;
}
export const statePath = resolve(dir, "fixture-state.json");
export const fixtureState = async (): Promise<FixtureState> =>
  JSON.parse(await readFile(statePath, "utf8"));
export async function until<T>(
  read: () => Promise<T>,
  matches: (value: T) => boolean,
  ms = 5000,
): Promise<T> {
  const end = Date.now() + ms;
  let value = await read();
  while (!matches(value) && Date.now() < end) {
    await Bun.sleep(50);
    value = await read().catch(() => value);
  }
  return value;
}
export async function fixtureItems(app?: string, includeMenus = false) {
  const data = await ok("macos_menu_extras", {
    operation: "list",
    ...(app ? { app } : {}),
    includeMenus,
  });
  const items = data.items as Extra[];
  const find = (description: string) =>
    items.find(
      (item) =>
        item.owner.bundleId === fixtureId && item.description === description,
    );
  return {
    data,
    items,
    menu: find("DU SysUI Menu"),
    action: find("DU SysUI Action"),
    listId: data.listId as string,
  };
}
export const titles = (rows: MenuRow[] = []) => rows.map((row) => row.title);
export async function select(
  path: string[],
  route: "open_menu" | "attached_menu",
  item: "menu" | "action" = "menu",
) {
  const list = await fixtureItems(fixtureId);
  return call("macos_menu_extras", {
    operation: "select",
    listId: list.listId,
    itemId: list[item]?.itemId,
    path,
    route,
  });
}
/** Refused selects resolve before pressing; check the menu state and selections afterwards. */
export async function refusedSelect(
  label: string,
  path: string[],
  route: "open_menu" | "attached_menu",
  code: string,
) {
  const before = await fixtureState();
  const { output } = await select(path, route);
  const state = await until(fixtureState, (value) => value.menuOpen === false);
  expect(
    `${route}: ${label} is refused with ${code}`,
    output?.error?.code === code,
    output?.error ?? output,
  );
  expect(
    `${route}: ${label} leaves no menu open and selects nothing`,
    state.menuOpen === false &&
      state.menuOpens - before.menuOpens ===
        state.menuCloses - before.menuCloses &&
      state.selections.length === before.selections.length &&
      (route === "attached_menu" ||
        String(output?.error?.message).includes("menu is closed")),
    { error: output?.error, state },
  );
}

export let outcome: "passed" | "failed" | "blocked" = "failed";
export let failure: string | undefined;
export let fixturePid: number | undefined;
try {
  let { state } = await phase1({
    root,
    dir,
    client,
    expect,
    ok,
    records,
    userFront,
    foreground,
    get outcome() {
      return outcome;
    },
    set outcome(value) {
      outcome = value;
    },
    statePath,
    fixtureApp,
    fixtureState,
    get fixturePid() {
      return fixturePid;
    },
    set fixturePid(value) {
      fixturePid = value;
    },
    until,
    fixtureItems,
    fixtureId,
    refused,
    titles,
    select,
    refusedSelect,
  });
  await phase2({
    root,
    dir,
    records,
    fixtureItems,
    fixtureId,
    ok,
    until,
    fixtureState,
    refused,
    expect,
    foreground,
    get state() {
      return state;
    },
    set state(value) {
      state = value;
    },
    select,
    call,
  });
  await phase3({
    foreground,
    skipped,
    foregroundReason,
    fixtureState,
    select,
    get state() {
      return state;
    },
    set state(value) {
      state = value;
    },
    until,
    expect,
    records,
    refusedSelect,
    fixtureItems,
    fixtureId,
    ok,
    titles,
    statePath,
    injector,
    get fixturePid() {
      return fixturePid;
    },
    set fixturePid(value) {
      fixturePid = value;
    },
    menuControl,
    call,
  });
  await phase4({
    ok,
    records,
    expect,
    call,
    get state() {
      return state;
    },
    set state(value) {
      state = value;
    },
    fixtureState,
  });
} catch (error) {
  failure =
    error instanceof Error ? (error.stack ?? error.message) : String(error);
  console.error(failure);
} finally {
  if (fixturePid !== undefined) {
    await writeFile(`${statePath}.cmd`, "quit").catch(() => {});
    const end = Date.now() + 3000;
    const alive = () => {
      try {
        process.kill(fixturePid as number, 0);
        return true;
      } catch {
        return false;
      }
    };
    while (alive() && Date.now() < end) await Bun.sleep(100);
    if (alive()) {
      const command = spawnSync(
        "ps",
        ["-p", String(fixturePid), "-o", "command="],
        {
          encoding: "utf8",
        },
      ).stdout;
      if (command.includes(fixtureApp)) process.kill(fixturePid, "SIGTERM");
    }
  }
  // Any other instance LaunchServices started from this checkout's fixture bundle.
  endFixtureProcesses(fixtureApp);
  // No test app may take the user's foreground; the user switching apps is only reported.
  try {
    const kept = assertUserFocusKept(userFront, "system-ui suite");
    records.push({ userFront, focus: kept });
    expect("no test app took the user's foreground", true, kept);
  } catch (error) {
    expect("no test app took the user's foreground", false, String(error));
  }
  await client.callTool({ name: "turn_ended", arguments: {} }).catch(() => {});
  await client.close().catch(() => {});
  await control.request("shutdown_if_idle").catch(() => {});
  control.close();
  // Remove this run's private socket once its worker no longer answers.
  const socket = String(process.env.MACOS_COMPUTER_USE_SOCKET_PATH);
  const deadline = Date.now() + 3000;
  let alive = true;
  while (alive && Date.now() < deadline) {
    alive = await queryWorker("permissions", socket).then(
      () => true,
      () => false,
    );
    if (alive) await Bun.sleep(100);
  }
  if (!alive)
    for (const file of [socket, `${socket}.lock`])
      await rm(file, { force: true });
  const passed = checks.filter((check) => check.passed).length;
  if ((outcome as string) !== "blocked")
    outcome =
      failure === undefined && checks.every((check) => check.passed)
        ? "passed"
        : "failed";
  const result = {
    outcome,
    failure,
    foreground,
    passed,
    failed: checks.length - passed,
    checks,
    skipped,
    environment: {
      macOS: spawnSync("sw_vers", ["-productVersion"], {
        encoding: "utf8",
      }).stdout.trim(),
      arch: process.arch,
      worker: process.env.MACOS_COMPUTER_USE_APP_PATH,
    },
    observedAt: new Date().toISOString(),
    records,
  };
  await writeFile(resolve(dir, "result.json"), JSON.stringify(result, null, 2));
  console.log(
    JSON.stringify({
      outcome,
      foreground,
      passed,
      failed: checks.length - passed,
      skipped: Object.keys(skipped).length,
      artifact: resolve(dir, "result.json"),
    }),
  );
  process.exitCode = outcome === "passed" ? 0 : 1;
}
