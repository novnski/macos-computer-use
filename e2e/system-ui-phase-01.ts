import { rm } from "node:fs/promises";
import { launchInBackground } from "./focus-guard.js";
export async function phase1(suiteContext: {
  client: typeof import("./system-ui.js").client;
  expect: typeof import("./system-ui.js").expect;
  ok: typeof import("./system-ui.js").ok;
  records: typeof import("./system-ui.js").records;
  userFront: typeof import("./system-ui.js").userFront;
  foreground: typeof import("./system-ui.js").foreground;
  outcome: typeof import("./system-ui.js").outcome;
  statePath: typeof import("./system-ui.js").statePath;
  fixtureApp: typeof import("./system-ui.js").fixtureApp;
  fixtureState: typeof import("./system-ui.js").fixtureState;
  fixturePid: typeof import("./system-ui.js").fixturePid;
  until: typeof import("./system-ui.js").until;
  fixtureItems: typeof import("./system-ui.js").fixtureItems;
  fixtureId: typeof import("./system-ui.js").fixtureId;
  refused: typeof import("./system-ui.js").refused;
  titles: typeof import("./system-ui.js").titles;
  select: typeof import("./system-ui.js").select;
  refusedSelect: typeof import("./system-ui.js").refusedSelect;
}) {
  const {
    client,
    expect,
    ok,
    records,
    userFront,
    foreground,
    statePath,
    fixtureApp,
    fixtureState,
    until,
    fixtureItems,
    fixtureId,
    refused,
    titles,
    select,
    refusedSelect,
  } = suiteContext;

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
    suiteContext.outcome = "blocked";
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
  suiteContext.fixturePid = launched.pid;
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
    !defaultApps.some((app) => app.pid === suiteContext.fixturePid),
  );
  const backgroundApps = (
    await ok("macos_list_apps", { includeBackground: true })
  ).apps as {
    pid: number;
    bundleId: string;
    kind: string;
    isRunning: boolean;
  }[];
  const fixtureRow = backgroundApps.find(
    (app) => app.pid === suiteContext.fixturePid,
  );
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
  return { state };
}
