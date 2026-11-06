import { spawnSync } from "node:child_process";
import { writeFile } from "node:fs/promises";
import type { FixtureState, MenuRow } from "./system-ui.js";
export async function phase3(suiteContext: {
  foreground: typeof import("./system-ui.js").foreground;
  skipped: typeof import("./system-ui.js").skipped;
  foregroundReason: typeof import("./system-ui.js").foregroundReason;
  fixtureState: typeof import("./system-ui.js").fixtureState;
  select: typeof import("./system-ui.js").select;
  state: FixtureState;
  until: typeof import("./system-ui.js").until;
  expect: typeof import("./system-ui.js").expect;
  records: typeof import("./system-ui.js").records;
  refusedSelect: typeof import("./system-ui.js").refusedSelect;
  fixtureItems: typeof import("./system-ui.js").fixtureItems;
  fixtureId: typeof import("./system-ui.js").fixtureId;
  ok: typeof import("./system-ui.js").ok;
  titles: typeof import("./system-ui.js").titles;
  statePath: typeof import("./system-ui.js").statePath;
  injector: typeof import("./system-ui.js").injector;
  fixturePid: typeof import("./system-ui.js").fixturePid;
  menuControl: typeof import("./system-ui.js").menuControl;
  call: typeof import("./system-ui.js").call;
}) {
  const {
    foreground,
    skipped,
    foregroundReason,
    fixtureState,
    select,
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
    menuControl,
    call,
  } = suiteContext;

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
    suiteContext.state = await until(
      fixtureState,
      (value) => value.selections.length === before.selections.length + 1,
    );
    expect(
      "open_menu select records Record Alpha and reports the menu closed",
      alpha.output?.ok === true &&
        suiteContext.state.selections.at(-1)?.title === "Record Alpha" &&
        alpha.data.menuOpened === true &&
        alpha.data.menuClosed === true &&
        alpha.data.frontmostUnchanged === true &&
        suiteContext.state.menuOpen === false &&
        suiteContext.state.menuOpens === suiteContext.state.menuCloses,
      { alpha: alpha.output, state: suiteContext.state },
    );
    records.push({ openMenuSelectMs: alpha.data.elapsedMs });
    const sub = await select(["More", "Record Nested"], "open_menu");
    suiteContext.state = await until(
      fixtureState,
      (value) => value.selections.length === before.selections.length + 2,
    );
    expect(
      "open_menu submenu path records Record Nested",
      sub.output?.ok === true &&
        suiteContext.state.selections.at(-1)?.title === "Record Nested" &&
        suiteContext.state.menuOpen === false,
      { sub: sub.output, state: suiteContext.state },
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
      suiteContext.state = await until(
        fixtureState,
        (value) => value.menuOpen === false,
      );
      const liveTitles = titles(opened.menu as MenuRow[]);
      records.push({ openMs: opened.elapsedMs });
      expect(
        "open reads the live menu and closes it",
        opened.menuOpened === true &&
          opened.menuClosed === true &&
          liveTitles.includes("Record Beta") &&
          liveTitles.some((title) => /^Opened \d+$/.test(title)) &&
          suiteContext.state.menuOpen === false &&
          suiteContext.state.menuOpens > opensBefore,
        { liveTitles, opened, state: suiteContext.state },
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
      const injected = spawnSync(injector, [String(suiteContext.fixturePid)]);
      const { output } = await pending;
      suiteContext.state = await until(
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
          suiteContext.state.menuOpen === false &&
          suiteContext.state.menuOpens === suiteContext.state.menuCloses &&
          suiteContext.state.selections.length === count,
        { error: output?.error ?? output?.data, state: suiteContext.state },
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
      suiteContext.state = await fixtureState();
      expect(
        "operator pause refuses the select before pressing the status item",
        paused.pressed === true &&
          pausedNow === true &&
          output?.error?.code === "operator_paused" &&
          suiteContext.state.menuOpens === before.menuOpens &&
          suiteContext.state.selections.length === before.selections.length,
        { paused, error: output?.error, state: suiteContext.state },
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
    subrole?: string;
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
  // The live process beside the Dock's own flag: a row can exist and still say "not running".
  const { data: liveApps } = await call("macos_list_apps");
  const finderProcess = (
    (liveApps.apps ?? []) as {
      pid: number;
      bundleId?: string;
      isRunning?: boolean;
    }[]
  ).find((app) => app.bundleId === "com.apple.finder");
  const finderRow = dockItems.find((item) => item.title === "Finder");
  expect(
    "Dock lists Finder as a running application",
    dockItems.some(
      (item) =>
        item.title === "Finder" &&
        item.kind === "application" &&
        item.running === true,
    ),
    {
      rows: dockItems.length,
      runningRows: dockItems.filter((item) => item.running === true).length,
      finderRow: finderRow
        ? {
            kind: finderRow.kind,
            subrole: finderRow.subrole,
            running: finderRow.running,
            section: finderRow.section,
          }
        : null,
      finderProcess: finderProcess
        ? { pid: finderProcess.pid, isRunning: finderProcess.isRunning }
        : null,
    },
  );
  expect(
    "Dock application items carry a running indicator",
    dockItems
      .filter((item) => item.kind === "application")
      .every((item) => typeof item.running === "boolean"),
  );
  // Separators, folders and the Trash have no running attribute; that alone is not a partial read.
  expect("Dock read of every item is not marked truncated", !dock.truncated, {
    rows: dockItems.length,
    truncated: dock.truncated,
  });
  expect(
    "Dock orientation names the screen edge of its item list",
    ["bottom", "left", "right"].includes(String(dock.orientation)),
    { orientation: dock.orientation },
  );
}
