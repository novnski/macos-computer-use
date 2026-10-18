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
import {
  assertUserFocusKept,
  foregroundSkipReason,
  foregroundTests,
  frontmostApp,
  launchInBackground,
} from "./focus-guard.js";
import { socketPath } from "./socket-dir.js";
import { endFixtureProcesses, stageTestWorker } from "./test-worker.js";

const root = resolve(import.meta.dir, "..");
const dir = resolve(
  root,
  `artifacts/system-ui-${new Date().toISOString().replace(/[:.]/g, "-")}`,
);
await mkdir(dir, { recursive: true });
const foreground = foregroundTests;
// The user's frontmost app before anything starts; a test app must never take it.
const userFront = frontmostApp();
const fixtureId = "dev.novnski.macos-computer-use.fixture.system-ui";
const fixtureApp = resolve(
  root,
  "build/macOS Computer Use System UI Fixture.app",
);
await mkdir(`${fixtureApp}/Contents/MacOS`, { recursive: true });
await writeFile(
  `${fixtureApp}/Contents/Info.plist`,
  `<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>${fixtureId}</string><key>CFBundleName</key><string>macOS Computer Use System UI Fixture</string><key>CFBundleExecutable</key><string>system-ui-fixture</string><key>CFBundlePackageType</key><string>APPL</string><key>LSUIElement</key><true/></dict></plist>`,
);
const compile = spawnSync(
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
const injector = resolve(dir, "external-input");
const menuControl = resolve(dir, "menu-control");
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
const { NativeWorker, queryWorker } = await import("../src/native.js");
const control = new NativeWorker();
const client = new Client({ name: "system-ui-e2e", version: "1" });
await client.connect(
  new StdioClientTransport({
    command: process.execPath,
    args: [resolve(root, "dist/server.js")],
    stderr: "pipe",
    env: process.env as Record<string, string>,
  }),
);

type Structured = {
  ok: boolean;
  data?: Record<string, unknown>;
  error?: { code: string; message: string };
};
type Extra = {
  itemId: string;
  owner: { pid: number; bundleId: string; name: string; kind: string };
  role: string;
  title: string;
  description: string;
  identifier: string;
  frame?: { x: number; y: number; width: number; height: number };
  display: { displayId: number; isMain: boolean } | null;
  visible: boolean;
  hasAttachedMenu: boolean;
  actions: string[];
  isMacOSComputerUse?: boolean;
  attachedMenu?: MenuRow[];
};
type MenuRow = {
  title: string;
  enabled: boolean;
  separator?: boolean;
  submenu?: MenuRow[];
};
type FixtureState = {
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

const records: Record<string, unknown>[] = [];
const checks: { name: string; passed: boolean; detail?: unknown }[] = [];
const skipped: Record<string, string> = {
  fixtureNotification:
    "Posting a notification needs the fixture bundle's notification authorization, which shows a system permission prompt; the suite never triggers or clicks permission dialogs. Notification enumeration is verified for shape against the live Notification Center only.",
};
const foregroundReason = `${foregroundSkipReason} (opens a status-item menu: system menu tracking receives the user's keyboard and mouse input)`;
function expect(name: string, passed: boolean, detail?: unknown) {
  checks.push({ name, passed, ...(detail === undefined ? {} : { detail }) });
  if (!passed) console.error(`FAIL ${name}: ${JSON.stringify(detail)}`);
  return passed;
}
async function call(name: string, args: Record<string, unknown> = {}) {
  const result = await client.callTool({ name, arguments: args });
  const output = result.structuredContent as Structured | undefined;
  records.push({ name, args, output: output ?? result.content });
  return { result, output, data: output?.data ?? {} };
}
async function ok(name: string, args: Record<string, unknown> = {}) {
  const { result, output, data } = await call(name, args);
  if (result.isError || !output?.ok)
    throw new Error(
      `${name} failed: ${JSON.stringify(output?.error ?? result.content)}`,
    );
  return data;
}
async function refused(
  label: string,
  name: string,
  args: Record<string, unknown>,
  code: string,
) {
  const { output } = await call(name, args);
  expect(label, output?.error?.code === code, output?.error ?? output);
  return output?.error;
}
const statePath = resolve(dir, "fixture-state.json");
const fixtureState = async (): Promise<FixtureState> =>
  JSON.parse(await readFile(statePath, "utf8"));
async function until<T>(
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
async function fixtureItems(app?: string, includeMenus = false) {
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
const titles = (rows: MenuRow[] = []) => rows.map((row) => row.title);
async function select(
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
async function refusedSelect(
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

let outcome: "passed" | "failed" | "blocked" = "failed";
let failure: string | undefined;
let fixturePid: number | undefined;
try {
  const tools = (await client.listTools()).tools.map((tool) => tool.name);
  expect(
    "MCP lists the system UI tools",
    ["macos_menu_extras", "macos_notifications", "macos_dock"].every((name) =>
      tools.includes(name),
    ),
    tools,
  );
  const permissions = await ok("macos_permissions");
  records.push({ userFront, foreground });
  if (permissions.accessibility !== true) {
    outcome = "blocked";
    throw new Error(
      "Accessibility permission is missing for the worker; UI verification blocked",
    );
  }

  // Launch the accessory fixture in the background through LaunchServices.
  await rm(statePath, { force: true });
  const launched = await launchInBackground(
    fixtureApp,
    [statePath],
    async () => (await fixtureState()).pid,
  );
  fixturePid = launched.pid;
  let state = await fixtureState();
  const ready = await until(
    () => fixtureItems(fixtureId),
    (value) => value.menu !== undefined && value.action !== undefined,
    8000,
  );
  expect(
    "fixture status items are exposed to Accessibility",
    ready.menu !== undefined && ready.action !== undefined,
    ready.items,
  );

  // Background-app inventory: default output unchanged; opt-in adds kind.
  const defaultApps = (await ok("macos_list_apps")).apps as Record<
    string,
    unknown
  >[];
  expect(
    "default macos_list_apps output has no kind field",
    defaultApps.every(
      (app) => !("kind" in app) && !("activationPolicy" in app),
    ),
  );
  expect(
    "default macos_list_apps excludes the accessory fixture",
    !defaultApps.some((app) => app.pid === fixturePid),
  );
  const backgroundApps = (
    await ok("macos_list_apps", { includeBackground: true })
  ).apps as {
    pid: number;
    bundleId: string;
    kind: string;
    isRunning: boolean;
  }[];
  const fixtureRow = backgroundApps.find((app) => app.pid === fixturePid);
  expect(
    "includeBackground lists the fixture as accessory",
    fixtureRow?.kind === "accessory",
    fixtureRow,
  );
  expect(
    "includeBackground marks the Dock as system_ui",
    backgroundApps.some(
      (app) => app.bundleId === "com.apple.dock" && app.kind === "system_ui",
    ),
  );
  expect(
    "includeBackground rows all carry a known kind",
    backgroundApps.every((app) =>
      ["regular", "accessory", "system_ui"].includes(app.kind),
    ),
  );
  const regularCount = defaultApps.filter((app) => app.isRunning).length;
  expect(
    "includeBackground keeps every default running app",
    backgroundApps.filter((app) => app.isRunning && app.kind === "regular")
      .length >= regularCount,
    {
      regularCount,
      background: backgroundApps.filter((app) => app.isRunning).length,
    },
  );

  // System-wide status-item list (read-only).
  const wide = await fixtureItems();
  const owners = new Map<string, number>();
  for (const item of wide.items)
    owners.set(item.owner.kind, (owners.get(item.owner.kind) ?? 0) + 1);
  records.push({
    systemWide: {
      count: wide.items.length,
      byOwnerKind: Object.fromEntries(owners),
      scannedOwners: wide.data.scannedOwners,
      elapsedMs: wide.data.elapsedMs,
      errors: wide.data.errors,
      truncated: wide.data.truncated,
      displays: wide.data.displays,
    },
  });
  expect(
    "system-wide list includes both fixture items",
    wide.menu !== undefined && wide.action !== undefined,
  );
  expect(
    "every status item has owner, itemId, role and display shape",
    wide.items.every(
      (item) =>
        typeof item.itemId === "string" &&
        typeof item.owner.pid === "number" &&
        typeof item.owner.bundleId === "string" &&
        item.role === "AXMenuBarItem" &&
        (item.visible
          ? item.display !== null && item.frame !== undefined
          : true),
    ),
  );
  expect(
    "system menu extras are enumerated",
    wide.items.some((item) => item.owner.kind === "system_ui"),
    Object.fromEntries(owners),
  );
  expect(
    "fixture menu item has an attached menu, action item has none",
    wide.menu?.hasAttachedMenu === true &&
      wide.action?.hasAttachedMenu === false,
  );
  expect(
    "fixture items have a visible frame on a display",
    wide.menu?.visible === true &&
      wide.menu.display !== null &&
      (wide.menu.frame?.width ?? 0) > 0,
    wide.menu,
  );
  expect(
    "system-wide list is under 3 s",
    Number(wide.data.elapsedMs) < 3000,
    wide.data.elapsedMs,
  );
  state = await fixtureState();
  expect(
    "listing without includeMenus runs no menu-update code",
    state.menuOpens === 0,
    state,
  );
  await refused(
    "includeMenus without one app is refused",
    "macos_menu_extras",
    { operation: "list", includeMenus: true },
    "app_required",
  );

  // Attached menu read for one exact owner (no menu is shown).
  const attached = await fixtureItems(fixtureId, true);
  const attachedMenu = attached.menu?.attachedMenu ?? [];
  const more = attachedMenu.find((row) => row.title === "More");
  expect(
    "attached menu lists items, submenu and disabled state",
    titles(attachedMenu).includes("Record Alpha") &&
      titles(more?.submenu).includes("Record Nested") &&
      attachedMenu.find((row) => row.title === "Disabled Item")?.enabled ===
        false &&
      attachedMenu.some((row) => row.separator === true),
    attachedMenu,
  );
  state = await fixtureState();
  records.push({ menuOpensAfterAttachedRead: state.menuOpens });
  expect("attached read leaves no menu open", state.menuOpen === false, state);

  // attached_menu route: choose entries without opening any menu (no menu tracking).
  const beforeDirect = await fixtureState();
  const direct = await select(["Record Beta"], "attached_menu");
  state = await until(fixtureState, (value) =>
    value.selections.some((row) => row.title === "Record Beta"),
  );
  expect(
    "attached_menu route records Record Beta without an open menu",
    direct.output?.ok === true &&
      state.selections.at(-1)?.title === "Record Beta" &&
      state.selections.at(-1)?.menuOpen === false &&
      direct.data.menuOpened === undefined &&
      direct.data.frontmostUnchanged === true &&
      state.menuOpen === false,
    { direct: direct.output, state },
  );
  const nested = await select(["More", "Record Nested"], "attached_menu");
  state = await until(fixtureState, (value) =>
    value.selections.some((row) => row.title === "Record Nested"),
  );
  expect(
    "attached_menu submenu path records Record Nested",
    nested.output?.ok === true &&
      state.selections.at(-1)?.title === "Record Nested",
    { nested: nested.output, state },
  );
  expect(
    "attached_menu selects showed no menu",
    state.menuOpen === false &&
      state.selections
        .slice(beforeDirect.selections.length)
        .every((row) => row.menuOpen === false),
    state,
  );
  await refusedSelect(
    "disabled item",
    ["Disabled Item"],
    "attached_menu",
    "menu_item_disabled",
  );
  await refusedSelect(
    "missing item",
    ["Nope"],
    "attached_menu",
    "menu_item_not_found",
  );
  await refusedSelect(
    "non-leaf item",
    ["More"],
    "attached_menu",
    "menu_item_has_submenu",
  );
  {
    const list = await fixtureItems(fixtureId);
    await ok("macos_menu_extras", {
      operation: "select",
      listId: list.listId,
      itemId: list.menu?.itemId,
      path: ["Record Alpha"],
      route: "attached_menu",
    });
    const count = (
      await until(fixtureState, (value) =>
        value.selections.some((row) => row.title === "Record Alpha"),
      )
    ).selections.length;
    await refused(
      "a consumed list is refused",
      "macos_menu_extras",
      {
        operation: "select",
        listId: list.listId,
        itemId: list.menu?.itemId,
        path: ["Record Beta"],
        route: "attached_menu",
      },
      "stale_observation",
    );
    expect(
      "the refused stale select pressed nothing",
      (await fixtureState()).selections.length === count,
    );
  }

  // The worker's own status item is shown while a session is active; it is described in-process.
  const feedback = await ok("macos_feedback");
  const withOwn = await fixtureItems();
  const own = withOwn.items.find((item) => item.isMacOSComputerUse === true);
  expect(
    "macOS Computer Use's own status item is listed exactly when it is visible",
    (own !== undefined) === (feedback.statusItemVisible === true),
    { statusItemVisible: feedback.statusItemVisible, own },
  );
  if (own)
    await refused(
      "acting on macOS Computer Use's own status item is refused",
      "macos_menu_extras",
      { operation: "open", listId: withOwn.listId, itemId: own.itemId },
      "self_target_refused",
    );

  // Turn end invalidates lists like observations.
  {
    const list = await fixtureItems(fixtureId);
    const count = (await fixtureState()).selections.length;
    await ok("turn_ended");
    await refused(
      "a list taken before turn end is refused",
      "macos_menu_extras",
      {
        operation: "select",
        listId: list.listId,
        itemId: list.menu?.itemId,
        path: ["Record Beta"],
        route: "attached_menu",
      },
      "stale_observation",
    );
    expect(
      "the refused post-turn select pressed nothing",
      (await fixtureState()).selections.length === count,
    );
  }

  // A status item without a menu: AXPress runs its button action. Pressing a menu-bar app's item
  // usually opens a popover or brings that app forward, so the default "never" foreground policy
  // refuses it before anything is pressed.
  if (!foreground) {
    const list = await fixtureItems(fixtureId);
    await refused(
      "the foreground policy refuses pressing a status item",
      "macos_menu_extras",
      { operation: "open", listId: list.listId, itemId: list.action?.itemId },
      "foreground_blocked_by_policy",
    );
    expect(
      "a refused press runs nothing",
      (await fixtureState()).buttonPresses === 0,
    );
  } else {
    const list = await fixtureItems(fixtureId);
    const pressed = await ok("macos_menu_extras", {
      operation: "open",
      listId: list.listId,
      itemId: list.action?.itemId,
    });
    state = await until(fixtureState, (value) => value.buttonPresses === 1);
    expect(
      "menu-less item reports no menu and its action ran once",
      pressed.menuOpened === false &&
        state.buttonPresses === 1 &&
        state.menuOpens === state.menuCloses &&
        pressed.frontmostUnchanged === true &&
        String(pressed.message).includes("no menu opened"),
      { pressed, state },
    );
    const { output } = await select(["Anything"], "open_menu", "action");
    state = await until(fixtureState, (value) => value.buttonPresses === 2);
    expect(
      "select on a menu-less item is refused after exactly one press",
      output?.error?.code === "menu_not_opened" && state.buttonPresses === 2,
      { error: output?.error, state },
    );
  }

  // cua API through the js tool (attached route; listApps with includeBackground).
  {
    const before = (await fixtureState()).selections.length;
    const js = await call("js", {
      code: `const r = await cua.systemUI.selectMenuExtra({bundleId:${JSON.stringify(fixtureId)}, description:"DU SysUI Menu"}, ["Record Beta"], {route:"attached_menu", emit:false}); const apps = await cua.listApps({includeBackground:true, emit:false}); const extras = await cua.systemUI.menuExtras({app:${JSON.stringify(fixtureId)}, emit:false}); nodeRepl.write(JSON.stringify({marker:"system-ui", status:r.status, fixtureKind: apps.find(a => a.id === ${JSON.stringify(fixtureId)})?.kind, extras: extras.items.length}));`,
    });
    const text = (js.result.content as { type: string; text?: string }[])
      .map((item) => item.text ?? "")
      .find((value) => value.includes('"marker":"system-ui"'));
    const parsed = text ? JSON.parse(text) : undefined;
    state = await until(
      fixtureState,
      (value) => value.selections.length === before + 1,
    );
    expect(
      "cua.systemUI selectMenuExtra/menuExtras and listApps({includeBackground}) work",
      parsed?.status === "dispatched" &&
        parsed?.fixtureKind === "accessory" &&
        parsed?.extras === 2 &&
        state.selections.at(-1)?.title === "Record Beta",
      { parsed, content: js.result.content },
    );
  }

  if (!foreground) {
    for (const step of [
      "open_menu select (Record Alpha, submenu path)",
      "open_menu refusals (disabled, missing, non-leaf) close the opened menu",
      "open reads the live menu and closes it",
      "external input while the menu opens aborts and closes it",
      "operator pause from the worker's own menu refuses before pressing",
    ])
      skipped[step] = foregroundReason;
  } else {
    // Open a menu, choose an item, close it: frontmost and activation unchanged.
    const before = await fixtureState();
    const alpha = await select(["Record Alpha"], "open_menu");
    state = await until(
      fixtureState,
      (value) => value.selections.length === before.selections.length + 1,
    );
    expect(
      "open_menu select records Record Alpha and reports the menu closed",
      alpha.output?.ok === true &&
        state.selections.at(-1)?.title === "Record Alpha" &&
        alpha.data.menuOpened === true &&
        alpha.data.menuClosed === true &&
        alpha.data.frontmostUnchanged === true &&
        state.menuOpen === false &&
        state.menuOpens === state.menuCloses,
      { alpha: alpha.output, state },
    );
    records.push({ openMenuSelectMs: alpha.data.elapsedMs });
    const sub = await select(["More", "Record Nested"], "open_menu");
    state = await until(
      fixtureState,
      (value) => value.selections.length === before.selections.length + 2,
    );
    expect(
      "open_menu submenu path records Record Nested",
      sub.output?.ok === true &&
        state.selections.at(-1)?.title === "Record Nested" &&
        state.menuOpen === false,
      { sub: sub.output, state },
    );
    await refusedSelect(
      "disabled item",
      ["Disabled Item"],
      "open_menu",
      "menu_item_disabled",
    );
    await refusedSelect(
      "missing item",
      ["Nope"],
      "open_menu",
      "menu_item_not_found",
    );
    await refusedSelect(
      "non-leaf item",
      ["More"],
      "open_menu",
      "menu_item_has_submenu",
    );

    // Read the live menu: the retitled item proves the menu really opened.
    {
      const list = await fixtureItems(fixtureId);
      const opensBefore = (await fixtureState()).menuOpens;
      const opened = await ok("macos_menu_extras", {
        operation: "open",
        listId: list.listId,
        itemId: list.menu?.itemId,
      });
      state = await until(fixtureState, (value) => value.menuOpen === false);
      const liveTitles = titles(opened.menu as MenuRow[]);
      records.push({ openMs: opened.elapsedMs });
      expect(
        "open reads the live menu and closes it",
        opened.menuOpened === true &&
          opened.menuClosed === true &&
          liveTitles.includes("Record Beta") &&
          liveTitles.some((title) => /^Opened \d+$/.test(title)) &&
          state.menuOpen === false &&
          state.menuOpens > opensBefore,
        { liveTitles, opened, state },
      );
    }

    // External input reaching the owner while its menu opens aborts and closes it. The injector
    // is a separate process (OS-delivered external input, not physical hardware input).
    {
      const count = (await fixtureState()).selections.length;
      await Bun.sleep(800);
      await writeFile(`${statePath}.cmd`, "slow");
      await until(fixtureState, (value) => value.slowPending === true);
      const pending = select(["Record Alpha"], "open_menu");
      await Bun.sleep(600);
      const injected = spawnSync(injector, [String(fixturePid)]);
      const { output } = await pending;
      state = await until(
        fixtureState,
        (value) =>
          value.menuOpen === false && value.menuOpens === value.menuCloses,
      );
      expect(
        "external input while the menu opens aborts, closes it and selects nothing",
        injected.status === 0 &&
          [
            "user_interaction_active",
            "user_intervention_requires_observation",
          ].includes(String(output?.error?.code)) &&
          String(output?.error?.message).includes("menu is closed") &&
          state.menuOpen === false &&
          state.menuOpens === state.menuCloses &&
          state.selections.length === count,
        { error: output?.error ?? output?.data, state },
      );
    }

    // Pause from the worker's own menu (as the user would) refuses before anything is pressed.
    {
      const workerPid = String((await ok("macos_permissions")).pid);
      const menu = (title: string): { trusted?: boolean; pressed?: boolean } =>
        JSON.parse(
          spawnSync(menuControl, [title, workerPid], { encoding: "utf8" })
            .stdout || "{}",
        );
      // AppKit runs a command chosen in an open menu only after its selection flash.
      const pausedState = async () => (await ok("macos_feedback")).paused;
      await Bun.sleep(800);
      const list = await fixtureItems(fixtureId);
      const before = await fixtureState();
      const paused = menu("Pause computer use");
      const pausedNow = await until(pausedState, (value) => value === true);
      const { output } = await call("macos_menu_extras", {
        operation: "select",
        listId: list.listId,
        itemId: list.menu?.itemId,
        path: ["Record Alpha"],
      });
      const resumed = menu("Resume computer use");
      const resumedNow = await until(pausedState, (value) => value === false);
      state = await fixtureState();
      expect(
        "operator pause refuses the select before pressing the status item",
        paused.pressed === true &&
          pausedNow === true &&
          output?.error?.code === "operator_paused" &&
          state.menuOpens === before.menuOpens &&
          state.selections.length === before.selections.length,
        { paused, error: output?.error, state },
      );
      expect(
        "resume from the worker menu",
        resumed.pressed === true && resumedNow === false,
        resumed,
      );
    }
  }

  // Read-only system UI.
  const notifications = await ok("macos_notifications");
  const banners = notifications.notifications as {
    texts: string[];
    kind: string;
    title: string;
  }[];
  records.push({
    notifications: {
      running: notifications.running,
      windows: notifications.windows,
      count: banners.length,
      kinds: banners.map((row) => row.kind),
    },
  });
  expect(
    "notification enumeration returns a well-formed list",
    typeof notifications.running === "boolean" &&
      Array.isArray(banners) &&
      banners.every(
        (row) => Array.isArray(row.texts) && typeof row.title === "string",
      ),
  );
  const dock = await ok("macos_dock");
  const dockItems = dock.items as {
    title: string;
    kind: string;
    running: boolean | null;
    section: number;
  }[];
  records.push({
    dock: {
      orientation: dock.orientation,
      count: dockItems.length,
      kinds: [...new Set(dockItems.map((item) => item.kind))],
      running: dockItems.filter((item) => item.running === true).length,
    },
  });
  expect(
    "Dock lists Finder as a running application",
    dockItems.some(
      (item) =>
        item.title === "Finder" &&
        item.kind === "application" &&
        item.running === true,
    ),
  );
  expect(
    "Dock application items carry a running indicator",
    dockItems
      .filter((item) => item.kind === "application")
      .every((item) => typeof item.running === "boolean"),
  );

  // The Dock's items are elements of an observation (round 3, 1dac89be observed an empty Dock;
  // docs/features/tool-loop.md, section 12g). Read-only: nothing is pressed or captured.
  const dockTree = await ok("macos_observe", { app: "com.apple.dock" });
  const dockElements = (dockTree.elements ?? []) as {
    role: string;
    title: string;
    actions: string[];
    bounds?: { x: number; y: number; width: number; height: number };
  }[];
  const finderItem = dockElements.find(
    (item) => item.role === "AXDockItem" && item.title === "Finder",
  );
  records.push({
    dockObservation: {
      elements: dockElements.length,
      dockItems: dockElements.filter((item) => item.role === "AXDockItem")
        .length,
      finderActions: finderItem?.actions,
    },
  });
  expect(
    "macos_observe lists the Dock's items with AXPress and AXShowMenu",
    finderItem !== undefined &&
      ["AXPress", "AXShowMenu"].every((action) =>
        finderItem.actions.includes(action),
      ),
    finderItem,
  );
  if (finderItem?.bounds) {
    const point = {
      x: finderItem.bounds.x + finderItem.bounds.width / 2,
      y: finderItem.bounds.y + finderItem.bounds.height / 2,
    };
    const { output: overDock } = await call("macos_click", {
      observationId: dockTree.observationId,
      ...point,
    });
    // An auto-hidden Dock leaves another app under the point: that refusal names the app instead.
    expect(
      "a coordinate click over the Dock is refused and points at its elements",
      overDock?.error?.code === "outside_app_window" &&
        /no window to capture or click by coordinates|is over/.test(
          overDock.error.message ?? "",
        ),
      overDock?.error ?? overDock,
    );
  }
  // Pressing a Dock item would open or bring an app to the front: under the "never" foreground
  // policy it is refused before anything is sent (review of 56dc0c8). Checked only under "never",
  // so the click can never reach the Dock.
  const policy = (
    (await ok("macos_permissions")).foregroundPolicy as
      | { mode?: string }
      | undefined
  )?.mode;
  if (finderItem && policy === "never") {
    const fresh = await ok("macos_observe", { app: "com.apple.dock" });
    const finderAgain = (
      (fresh.elements ?? []) as {
        role: string;
        title: string;
        elementId: string;
      }[]
    ).find((item) => item.role === "AXDockItem" && item.title === "Finder");
    const { output: pressed } = await call("macos_click", {
      observationId: fresh.observationId,
      elementId: finderAgain?.elementId,
    });
    expect(
      "pressing a Dock item is refused under the never foreground policy",
      pressed?.error?.code === "foreground_blocked_by_policy" &&
        (pressed.error.message ?? "").includes("Dock item"),
      pressed?.error ?? pressed,
    );
  } else
    records.push({ dockPressGate: `skipped: foreground policy ${policy}` });
  const { output: dockShot } = await call("macos_screenshot", {
    app: "com.apple.dock",
  });
  expect(
    "macos_screenshot of the Dock says it is system UI without a window",
    dockShot?.error?.code === "window_not_found" &&
      (dockShot.error.message ?? "").includes("system UI"),
    dockShot?.error ?? dockShot,
  );

  // Whole-sequence invariants.
  state = await fixtureState();
  expect(
    "fixture was never activated",
    state.activations === 0 && state.isActive === false,
    state,
  );
  expect(
    "no fixture menu is left open",
    state.menuOpen === false && state.menuOpens === state.menuCloses,
    state,
  );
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
  if (outcome !== "blocked")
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
