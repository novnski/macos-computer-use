import type { FixtureState } from "./system-ui.js";
export async function phase4(suiteContext: {
  ok: typeof import("./system-ui.js").ok;
  records: typeof import("./system-ui.js").records;
  expect: typeof import("./system-ui.js").expect;
  call: typeof import("./system-ui.js").call;
  state: FixtureState;
  fixtureState: typeof import("./system-ui.js").fixtureState;
}) {
  const { ok, records, expect, call, fixtureState } = suiteContext;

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
  suiteContext.state = await fixtureState();
  expect(
    "fixture was never activated",
    suiteContext.state.activations === 0 &&
      suiteContext.state.isActive === false,
    suiteContext.state,
  );
  expect(
    "no fixture menu is left open",
    suiteContext.state.menuOpen === false &&
      suiteContext.state.menuOpens === suiteContext.state.menuCloses,
    suiteContext.state,
  );
}
