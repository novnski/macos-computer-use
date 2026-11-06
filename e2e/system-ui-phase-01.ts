import { rm } from "node:fs/promises";
import { productRuntime } from "../scripts/product-entrypoints.js";
import { launchInBackground } from "./focus-guard.js";
import { applicationInventoryEvidence } from "./system-ui-app-inventory.js";
import { verifyInflightDesktopReadCancellation } from "./system-ui-inflight-cancel.js";
export async function phase1(suiteContext: {
  root: typeof import("./system-ui.js").root;
  dir: typeof import("./system-ui.js").dir;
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
  if (
    foreground &&
    productRuntime() === "rust" &&
    process.env.MACOS_COMPUTER_USE_E2E_VM === "1"
  ) {
    const feedback = await ok("macos_feedback");
    const policy = feedback.foregroundPolicy as
      | { mode?: string; allowedNow?: boolean; persistent?: boolean }
      | undefined;
    const ready =
      policy?.mode === "always" &&
      policy.allowedNow === true &&
      policy.persistent === true;
    records.push({ foregroundPolicyReadback: policy });
    expect(
      "the Rust foreground VM engine uses its isolated Always policy",
      ready,
      policy,
    );
    if (!ready)
      throw new Error(
        "Rust foreground policy was not established; no foreground action was sent",
      );
  }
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
  const beforePassive = state;
  const unchangedFixture = (before: typeof state, after: typeof state) =>
    after.menuOpens === before.menuOpens &&
    after.menuCloses === before.menuCloses &&
    after.buttonPresses === before.buttonPresses &&
    after.activations === before.activations &&
    after.isActive === before.isActive &&
    after.menuOpen === before.menuOpen &&
    JSON.stringify(after.selections) === JSON.stringify(before.selections);
  type PolicyCache = {
    parked?: boolean;
    activeConsumers?: number;
    activePins?: number;
    preferenceReads?: number;
  };
  let cacheBefore: PolicyCache | undefined;
  if (productRuntime() === "rust") {
    await until(
      async () => (await ok("macos_permissions")).policyCache as PolicyCache,
      (cache) =>
        cache?.parked === true &&
        cache.activeConsumers === 0 &&
        cache.activePins === 0,
      4000,
    );
    // The policy cache age is one second; permissions readback does not refresh it.
    await Bun.sleep(1300);
    cacheBefore = (await ok("macos_permissions")).policyCache as PolicyCache;
  }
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
  if (productRuntime() === "rust") {
    const cacheAfter = (await ok("macos_permissions"))
      .policyCache as PolicyCache;
    records.push({
      desktopPolicyRefresh: { before: cacheBefore, after: cacheAfter },
    });
    expect(
      "expired parked policy refreshes within desktop-owner read",
      cacheBefore?.parked === true &&
        cacheBefore.activeConsumers === 0 &&
        cacheBefore.activePins === 0 &&
        typeof cacheBefore.preferenceReads === "number" &&
        typeof cacheAfter?.preferenceReads === "number" &&
        cacheAfter.preferenceReads > cacheBefore.preferenceReads,
      { before: cacheBefore, after: cacheAfter },
    );
  }
  if (productRuntime() === "rust") {
    expect(
      "targeted passive fixture list is complete and actionable",
      ready.data.actionable === true &&
        ready.data.truncated === false &&
        Array.isArray(ready.data.errors) &&
        ready.data.errors.length === 0,
      ready.data,
    );
    expect(
      "passive fixture rows report uninspected menu presence as unknown",
      ready.menu?.hasAttachedMenu === null &&
        ready.action?.hasAttachedMenu === null,
      ready.items,
    );
  } else {
    expect(
      "legacy fixture reports its attached-menu shape",
      ready.menu?.hasAttachedMenu === true &&
        ready.action?.hasAttachedMenu === false,
      ready.items,
    );
  }
  await Bun.sleep(250);
  state = await fixtureState();
  expect(
    "targeted passive listing causes no fixture effects",
    unchangedFixture(beforePassive, state),
    { beforePassive, after: state },
  );

  if (
    foreground &&
    productRuntime() === "rust" &&
    process.env.MACOS_COMPUTER_USE_E2E_VM === "1"
  ) {
    const inventory = await applicationInventoryEvidence({
      root: suiteContext.root,
      dir: suiteContext.dir,
      fixturePid: launched.pid,
      fixtureId,
      fixtureApp,
      client,
    });
    records.push({ appInventoryArtifact: inventory.artifact });
    expect(
      "public app inventory matches real running and installed fixtures",
      inventory.passed,
      inventory.checks.filter((item) => !item.passed),
    );
  }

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
  const wideErrors = wide.data.errors;
  const wideTruncated = wide.data.truncated;
  if (productRuntime() === "rust") {
    expect(
      "system-wide list authority matches complete accounting",
      Array.isArray(wideErrors) &&
        typeof wideTruncated === "boolean" &&
        typeof wide.data.actionable === "boolean" &&
        wide.data.actionable === (!wideTruncated && wideErrors.length === 0),
      {
        errors: wideErrors,
        truncated: wideTruncated,
        actionable: wide.data.actionable,
      },
    );
  }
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
    "system-wide passive rows report menu presence for their runtime contract",
    productRuntime() === "rust"
      ? wide.menu?.hasAttachedMenu === null &&
          wide.action?.hasAttachedMenu === null
      : wide.menu?.hasAttachedMenu === true &&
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
  await Bun.sleep(250);
  state = await fixtureState();
  expect(
    "listing without includeMenus runs no menu-update code or fixture action",
    unchangedFixture(beforePassive, state),
    { before: beforePassive, after: state },
  );
  if (productRuntime() === "rust") {
    const beforePartial = state;
    const partial = await ok("macos_menu_extras", {
      operation: "list",
      app: fixtureId,
      includeMenus: false,
      limit: 1,
    });
    const partialItems = partial.items as { itemId?: string }[];
    expect(
      "limited fixture list is incomplete and non-actionable",
      partial.truncated === true &&
        partial.actionable === false &&
        Array.isArray(partialItems) &&
        partialItems.length === 1 &&
        typeof partialItems[0]?.itemId === "string" &&
        typeof partial.listId === "string",
      partial,
    );
    if (
      !Array.isArray(partialItems) ||
      !partialItems[0]?.itemId ||
      typeof partial.listId !== "string"
    ) {
      throw new Error(
        `partial-list evidence unavailable: ${JSON.stringify(partial)}`,
      );
    }
    await refused(
      "partial list cannot authorize its actual item",
      "macos_menu_extras",
      {
        operation: "select",
        listId: partial.listId,
        itemId: partialItems[0].itemId,
        route: "attached_menu",
        path: ["Record Beta"],
      },
      "stale_observation",
    );
    await Bun.sleep(250);
    const afterPartial = await fixtureState();
    expect(
      "partial-list refusal has no fixture effect",
      unchangedFixture(beforePartial, afterPartial),
      { before: beforePartial, after: afterPartial, partial },
    );
  }
  await refused(
    "includeMenus without one app is refused",
    "macos_menu_extras",
    { operation: "list", includeMenus: true },
    "app_required",
  );

  // The armed read must be this fixture's first attached-menu read. On macOS 27 a read that followed
  // an earlier attached read settled without calling menuWillOpen, so the slow callback never ran.
  // The attached read below is now the later read and still has to return the full menu.
  if (productRuntime() === "rust") {
    state = await verifyInflightDesktopReadCancellation({
      fixtureState,
      statePath,
      until,
      fixturePid: () => suiteContext.fixturePid,
      expect,
      fixtureItems,
      fixtureId,
      unchangedFixture,
      records,
    });
  }

  // Attached menu read for one exact owner (no menu is shown).
  const attached = await fixtureItems(fixtureId, true);
  const attachedMenu = attached.menu?.attachedMenu ?? [];
  expect(
    "explicit attached-menu read resolves real menu presence",
    attached.menu?.hasAttachedMenu === true &&
      attached.action?.hasAttachedMenu === false,
    attached.items,
  );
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
