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
import { NativeWorker, queryWorker } from "../src/native.js";
import {
  assertUserFocusKept,
  type BackgroundApp,
  frontmostApp,
  launchInBackground,
} from "./focus-guard.js";
import { startPromptWatch } from "./prompt-watch.js";
import { signForTests } from "./sign.js";
import { socketPath } from "./socket-dir.js";
import {
  endFixtureProcesses,
  removeStoppedSocket,
  stageTestWorker,
} from "./test-worker.js";

const root = resolve(import.meta.dir, "..");
await stageTestWorker(root);
const stamp = new Date().toISOString().replace(/[:.]/g, "-");
const directory = resolve(root, `artifacts/interface-${stamp}`);
await mkdir(directory, { recursive: true });
// Proof of what reached the screen (e2e/prompt-watch.ts), started before any fixture or worker: the
// window shadow must read as a decoration, and the only large worker windows are the Settings and
// Timeline windows this suite opens itself.
const watch = await startPromptWatch(root, [
  "dev.novnski.macos-computer-use.worker",
]);
let watchStopped = false;
let suiteWindowsFrom = 0;
// This run's private worker socket (e2e/socket-dir.ts).
const socket = socketPath();
process.env.MACOS_COMPUTER_USE_SOCKET_PATH = socket;
process.env.MACOS_COMPUTER_USE_WORKER_MODE = "daemon";
const domain = "dev.novnski.macos-computer-use.worker.e2e";
const userFront = frontmostApp();

type Check = { name: string; ok: boolean; details?: unknown; at: string };
const checks: Check[] = [];
const records: Record<string, unknown> = {};
function check(name: string, ok: boolean, details?: unknown) {
  checks.push({ name, ok, details, at: new Date().toISOString() });
  process.stdout.write(`${ok ? "pass" : "FAIL"} ${name}\n`);
}
async function step(name: string, body: () => Promise<void>) {
  try {
    await body();
  } catch (error) {
    check(`${name} (threw)`, false, {
      error: error instanceof Error ? error.stack : String(error),
    });
  }
}
const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));
async function until<T>(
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
const fixtureDir = resolve(root, "build/interface-fixtures");
const deleteDomain = () => {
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
async function writeSettings(values: Record<string, unknown>) {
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
const binary = resolve(fixtureDir, "interface-fixture");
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
const roles = {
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
type Role = keyof typeof roles;
type FixtureState = {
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
const apps: Partial<Record<Role, BackgroundApp>> = {};
const statePath = (role: Role) => resolve(directory, `fixture-${role}.json`);
const controlPath = (role: Role) => resolve(directory, `control-${role}.txt`);
const fixtureState = async (role: Role) =>
  JSON.parse(await readFile(statePath(role), "utf8")) as FixtureState;
let commands = 0;
/** Sends a numbered command to a fixture and waits until it has handled it. */
async function command(role: Role, line: string) {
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
const client = new Client({ name: "Interface Agent", version: "1" }, {});
await client.connect(
  new StdioClientTransport({
    command: process.execPath,
    args: [resolve(root, "dist/server.js")],
    env: Object.fromEntries(
      Object.entries(process.env).filter(
        (entry): entry is [string, string] => entry[1] !== undefined,
      ),
    ),
    stderr: "pipe",
  }),
);
type Result = {
  ok: boolean;
  data: Record<string, unknown>;
  error?: { code: string; message: string; details?: Record<string, unknown> };
};
async function call(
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
type Element = { elementId: string; title?: string; role?: string };
async function press(role: Role) {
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
const native = new NativeWorker();
type Shadow = {
  visible: boolean;
  directlyBelowTarget?: boolean;
  targetWindowId?: number;
  targetBounds?: number[];
};
type Cursor = {
  label: string;
  scale: number;
  visible: boolean;
  targetWindowId?: number;
  shadow: Shadow;
};
type MenuRow = {
  title: string;
  enabled: boolean;
  sectionHeader?: boolean;
  subtitle?: string;
  customView?: boolean;
  submenu?: MenuRow[];
};
async function feedback() {
  return (await native.request("feedback")) as {
    statusItemVisible: boolean;
    settings: Record<string, unknown>;
    cursors: Cursor[];
    menu: MenuRow[];
  };
}
const agentCursor = async () =>
  (await feedback()).cursors.find((cursor) =>
    cursor.label.startsWith("Interface Agent"),
  );
const near = (bounds: number[] | undefined, frame: FixtureState["frame"]) =>
  !!bounds &&
  Math.abs(bounds[0] - frame.x) < 2 &&
  Math.abs(bounds[1] - frame.y) < 2 &&
  Math.abs(bounds[2] - frame.width) < 2 &&
  Math.abs(bounds[3] - frame.height) < 2;

let outcome = "failed";
try {
  await step("settings defaults and read-only access", async () => {
    await call("macos_permissions");
    const state = await feedback();
    records.defaults = state.settings;
    check(
      "settings live in the test domain",
      String(state.settings.domain).endsWith(".e2e"),
      state.settings.domain,
    );
    check(
      "defaults: icon only while active, sounds off, shadow on, no blocks",
      state.settings.menuBarAlways === false &&
        state.settings.soundsEnabled === false &&
        state.settings.windowShadow === true &&
        (state.settings.blockedApps as unknown[]).length === 0 &&
        (state.settings.blockedSites as unknown[]).length === 0,
      state.settings,
    );
    check("status item hidden while idle", state.statusItemVisible === false);
    const write = await native
      .request("activity", { operation: "set_settings", menuBarAlways: true })
      .then(
        () => ({ ok: true }),
        (error: Error) => ({ ok: false, error: String(error) }),
      );
    check("no worker method writes settings", !write.ok, write);
    check(
      "settings unchanged after the attempt",
      (await feedback()).settings.menuBarAlways === false,
    );
  });

  await step("5B cursor, window shadow and the 6C menu", async () => {
    const clicked = await press("target");
    check("click on the fixture", clicked.ok, clicked.error);
    const target = await fixtureState("target");
    const { value: cursor, ok } = await until(
      agentCursor,
      (value) => value?.shadow?.visible === true,
    );
    records.cursor = cursor;
    check(
      "cursor labelled with the client at scale 1",
      cursor?.label === "Interface Agent" && cursor?.scale === 1,
      cursor,
    );
    check(
      "shadow shown for the target window",
      ok && cursor?.shadow.targetWindowId === target.windowNumber,
      cursor?.shadow,
    );
    check(
      "shadow sits directly below the target window",
      cursor?.shadow.directlyBelowTarget === true,
      cursor?.shadow,
    );
    check(
      "shadow matches the window frame",
      near(cursor?.shadow.targetBounds, target.frame),
      { shadow: cursor?.shadow, frame: target.frame },
    );
    const menu = (await feedback()).menu;
    records.menu = menu;
    const titles = menu.map((row) => row.title);
    // Accessibility, VoiceOver and the keyboard press a view-based item without running its action,
    // so the 6C header only shows the state and every command is a standard item.
    check(
      "header row shows the state; Pause is a standard item below it",
      menu[0]?.title === "Computer Use" &&
        menu[0]?.customView === true &&
        menu[1]?.title === "Pause computer use" &&
        menu[1]?.subtitle === undefined &&
        menu[1]?.customView === undefined,
      menu.slice(0, 2),
    );
    check(
      "Agents section with the client's row",
      titles.includes("Agents") && titles.includes("Interface Agent"),
      titles,
    );
    check(
      "app row with Stop using in its submenu",
      menu.some(
        (row) =>
          row.title === roles.target.name &&
          row.submenu?.some(
            (item) => item.title === `Stop using ${roles.target.name}`,
          ),
      ),
      titles,
    );
    check(
      "Stop all enabled",
      menu.some(
        (row) => row.title.startsWith("Stop all computer use") && row.enabled,
      ),
    );
    for (const title of [
      "Activity Timeline…",
      "Settings…",
      "Capture Privacy…",
      "Permissions and setup…",
    ])
      check(
        `menu has ${title} as a standard item`,
        menu.some((row) => row.title === title && row.customView === undefined),
        titles,
      );
  });

  await step(
    "the shadow follows the window as the user handles it",
    async () => {
      await command("target", "move 260 240");
      let target = await fixtureState("target");
      let followed = await until(
        agentCursor,
        (value) =>
          value?.shadow?.visible === true &&
          near(value.shadow.targetBounds, target.frame),
      );
      check("moved: shadow returns at the new frame", followed.ok, {
        shadow: followed.value?.shadow,
        frame: target.frame,
      });
      check(
        "moved: still directly below the window",
        followed.value?.shadow.directlyBelowTarget === true,
      );
      await command("target", "resize 560 320");
      target = await fixtureState("target");
      followed = await until(
        agentCursor,
        (value) =>
          value?.shadow?.visible === true &&
          near(value.shadow.targetBounds, target.frame),
      );
      check("resized: shadow returns at the new size", followed.ok, {
        shadow: followed.value?.shadow,
        frame: target.frame,
      });
      await command("target", "cover");
      const covered = await agentCursor();
      check(
        "covered: shadow stays directly below the target",
        covered?.shadow.directlyBelowTarget === true,
        covered?.shadow,
      );
      await command("target", "raise");
      followed = await until(
        agentCursor,
        (value) => value?.shadow?.directlyBelowTarget === true,
      );
      check(
        "raised: shadow re-ordered below the window",
        followed.ok,
        followed.value?.shadow,
      );
      await command("target", "uncover");
      await command("target", "minimize");
      const hidden = await until(
        agentCursor,
        (value) => value?.shadow?.visible === false,
      );
      check("minimized: shadow hidden", hidden.ok, hidden.value?.shadow);
      await command("target", "restore");
      await sleep(800);
      const again = await press("target");
      const back = await until(
        agentCursor,
        (value) => value?.shadow?.visible === true,
      );
      check(
        "restored and used again: shadow back",
        again.ok && back.ok,
        back.value?.shadow,
      );
    },
  );

  await step("cursor and shadow settings are honored", async () => {
    await writeSettings({
      windowShadow: false,
      cursorScale: 1.5,
      cursorLabel: "client_app",
    });
    await press("target");
    const { value: cursor } = await until(
      agentCursor,
      (value) => value?.scale === 1.5,
    );
    records.customCursor = cursor;
    check(
      "shadow off: no shadow",
      cursor?.shadow.visible === false,
      cursor?.shadow,
    );
    check("scale 1.5 applied", cursor?.scale === 1.5, cursor);
    check(
      "label shows client and app",
      cursor?.label === `Interface Agent · ${roles.target.name}`,
      cursor?.label,
    );
    await writeSettings({
      windowShadow: true,
      cursorScale: 1,
      cursorLabel: "client",
    });
  });

  await step("menu-bar icon visibility setting", async () => {
    await call("turn_ended");
    const idle = await until(
      feedback,
      (value) => value.statusItemVisible === false,
    );
    check("idle: icon hidden by default", idle.ok);
    await writeSettings({ menuBarAlways: true });
    const always = await until(
      feedback,
      (value) => value.statusItemVisible === true,
    );
    check("always: icon shown while idle", always.ok);
    await writeSettings({ menuBarAlways: false });
    const hiddenAgain = await until(
      feedback,
      (value) => value.statusItemVisible === false,
    );
    check("back to while-active: hidden while idle", hiddenAgain.ok);
  });

  await step("blocked apps are refused without a prompt", async () => {
    const before = await fixtureState("blocked");
    await writeSettings({
      blockedApps: [{ key: roles.blocked.id, name: roles.blocked.name }],
    });
    const started = Date.now();
    const refused = await call("macos_observe", { app: roles.blocked.id });
    const elapsed = Date.now() - started;
    records.blockedRefusal = { error: refused.error, elapsed };
    check(
      "blocked app: consent_denied / blocked_by_user",
      !refused.ok &&
        refused.error?.code === "consent_denied" &&
        refused.error?.details?.reason === "blocked_by_user",
      refused.error,
    );
    check(
      "refusal returns at once (no prompt to wait on)",
      elapsed < 3000,
      elapsed,
    );
    const listed = await call("macos_list_apps");
    check(
      "app lists still include the blocked app",
      JSON.stringify(listed.data).includes(roles.blocked.id) ||
        JSON.stringify(listed.data).includes(roles.blocked.name),
    );
    check(
      "nothing reached the blocked app",
      (await fixtureState("blocked")).presses === before.presses,
    );
    const other = await call("macos_observe", { app: roles.target.id });
    check("other apps keep working", other.ok, other.error);
    await writeSettings({ blockedApps: [], blockFinance: true });
    const finance = await call("macos_observe", { app: roles.finance.id });
    check(
      "finance category blocked when chosen",
      !finance.ok && finance.error?.details?.reason === "blocked_by_user",
      finance.error,
    );
    await writeSettings({ blockFinance: false });
    const allowed = await call("macos_observe", { app: roles.blocked.id });
    check("unblocked app works again", allowed.ok, allowed.error);
  });

  await step(
    "Settings window opens behind, on the right page, and closes",
    async () => {
      suiteWindowsFrom = Date.now();
      const opened = (await native.request("activity", {
        operation: "open_settings",
        page: "blocked",
      })) as { visible: boolean; page: string };
      check(
        "open_settings shows the Blocked page",
        opened.visible === true && opened.page === "blocked",
        opened,
      );
      const closed = (await native.request("activity", {
        operation: "close_settings",
      })) as { visible: boolean };
      check("close_settings closes it", closed.visible === false, closed);
    },
  );

  await step("Timeline overview", async () => {
    const state = (await native.request("activity", {
      operation: "open_window",
    })) as { overview?: { today: number } };
    records.timeline = state;
    check(
      "overview counts today's actions",
      Number(state.overview?.today) >= 3,
      state.overview,
    );
    await native.request("activity", { operation: "close_window" });
  });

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
