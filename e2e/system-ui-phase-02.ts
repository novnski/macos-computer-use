import { productRuntime } from "../scripts/product-entrypoints.js";
import type { FixtureState } from "./system-ui.js";
import { proveNeverPolicy } from "./system-ui-never-policy.js";
export async function phase2(suiteContext: {
  root: typeof import("./system-ui.js").root;
  dir: typeof import("./system-ui.js").dir;
  records: typeof import("./system-ui.js").records;
  fixtureItems: typeof import("./system-ui.js").fixtureItems;
  fixtureId: typeof import("./system-ui.js").fixtureId;
  ok: typeof import("./system-ui.js").ok;
  until: typeof import("./system-ui.js").until;
  fixtureState: typeof import("./system-ui.js").fixtureState;
  refused: typeof import("./system-ui.js").refused;
  expect: typeof import("./system-ui.js").expect;
  foreground: typeof import("./system-ui.js").foreground;
  state: FixtureState;
  select: typeof import("./system-ui.js").select;
  call: typeof import("./system-ui.js").call;
}) {
  const {
    fixtureItems,
    fixtureId,
    ok,
    until,
    fixtureState,
    refused,
    expect,
    foreground,
    select,
    call,
  } = suiteContext;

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

  // The foreground VM branch uses a separate engine and Never policy for an independent refusal.
  if (
    foreground &&
    productRuntime() === "rust" &&
    process.env.MACOS_COMPUTER_USE_E2E_VM === "1"
  ) {
    const before = (await ok("macos_feedback")).foregroundPolicy as
      | { mode?: string; allowedNow?: boolean; persistent?: boolean }
      | undefined;
    const neverProof = await proveNeverPolicy(
      suiteContext.root,
      suiteContext.dir,
      fixtureId,
      fixtureState,
    );
    const after = (await ok("macos_feedback")).foregroundPolicy as
      | { mode?: string; allowedNow?: boolean; persistent?: boolean }
      | undefined;
    const unchanged =
      before?.mode === "always" &&
      before.allowedNow === true &&
      before.persistent === true &&
      after?.mode === "always" &&
      after.allowedNow === true &&
      after.persistent === true;
    suiteContext.records.push({
      neverPolicyProof: neverProof,
      mainPolicyBefore: before,
      mainPolicyAfter: after,
    });
    expect(
      "the separate Never probe leaves the main Always policy unchanged",
      unchanged,
      { before, after },
    );
    if (!unchanged)
      throw new Error(
        "Main foreground policy changed; no foreground action was sent",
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
    suiteContext.state = await until(
      fixtureState,
      (value) => value.buttonPresses === 1,
    );
    expect(
      "menu-less item reports no menu and its action ran once",
      pressed.menuOpened === false &&
        suiteContext.state.buttonPresses === 1 &&
        suiteContext.state.menuOpens === suiteContext.state.menuCloses &&
        pressed.frontmostUnchanged === true &&
        String(pressed.message).includes("no menu opened"),
      { pressed, state: suiteContext.state },
    );
    const { output } = await select(["Anything"], "open_menu", "action");
    suiteContext.state = await until(
      fixtureState,
      (value) => value.buttonPresses === 2,
    );
    expect(
      "select on a menu-less item is refused after exactly one press",
      output?.error?.code === "menu_not_opened" &&
        suiteContext.state.buttonPresses === 2,
      { error: output?.error, state: suiteContext.state },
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
    suiteContext.state = await until(
      fixtureState,
      (value) => value.selections.length === before + 1,
    );
    expect(
      "cua.systemUI selectMenuExtra/menuExtras and listApps({includeBackground}) work",
      parsed?.status === "dispatched" &&
        parsed?.fixtureKind === "accessory" &&
        parsed?.extras === 2 &&
        suiteContext.state.selections.at(-1)?.title === "Record Beta",
      { parsed, content: js.result.content },
    );
  }
}
