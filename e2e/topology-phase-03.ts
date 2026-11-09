import assert from "node:assert/strict";
import type {
  FixtureState,
  FixtureWindow,
  Rect,
  WindowJSON,
} from "./topology.js";
export async function phase3(suiteContext: {
  result: {
    status: string;
    matched: boolean;
    settled: boolean;
    after: WindowJSON;
    before: WindowJSON;
    onTargetDisplay?: boolean;
    frontmost: { changed: boolean };
    appWindowOrder?: number[];
    closed?: boolean;
  };
  guarded: <T>(
    label: string,
    body: () => Promise<T>,
    options?: {
      spaces?: boolean;
      targetActivates?: boolean;
      spaceSwitch?: boolean;
    },
  ) => Promise<T>;
  windowOp: (
    args: Record<string, unknown>,
    error?: string,
  ) => Promise<{
    status: string;
    matched: boolean;
    settled: boolean;
    after: WindowJSON;
    before: WindowJSON;
    onTargetDisplay?: boolean;
    frontmost: { changed: boolean };
    appWindowOrder?: number[];
    closed?: boolean;
  }>;
  constrained: FixtureWindow;
  check: typeof import("./topology.js").check;
  near: typeof import("./topology.js").near;
  byTitle: (s: FixtureState, title: string) => FixtureWindow;
  fixtureState: typeof import("./topology.js").fixtureState;
  initial: FixtureState;
  displays: {
    displayId: number;
    bounds: Rect;
    visibleFrame: Rect | null;
    scale: number;
    isMain: boolean;
    name: string;
    currentSpaceId?: number;
  }[];
  layoutWindows: {
    windowId: number;
    pid: number;
    bounds: Rect;
    displayId: number | null;
    zIndex: number | null;
    spaceIds: number[] | null;
    onScreen: boolean;
  }[];
  fixturePid: typeof import("./topology.js").fixturePid;
  main: FixtureWindow;
  fixture: FixtureState;
  until: typeof import("./topology.js").until;
  call: typeof import("./topology.js").call;
  original: Rect;
  records: typeof import("./topology.js").records;
  user: {
    frontmostApp: { pid: number };
    focusedWindow: {
      windowId: number;
      displayId: number;
      source: string;
    } | null;
    pointer: { x: number; y: number };
    pointerDisplayId: number | null;
  };
  state: typeof import("./topology.js").state;
  placementStatePath: typeof import("./topology.js").placementStatePath;
  placementApp: typeof import("./topology.js").placementApp;
  placementPid: typeof import("./topology.js").placementPid;
}) {
  const {
    guarded,
    windowOp,
    constrained,
    check,
    near,
    byTitle,
    fixtureState,
    initial,
    displays,
    layoutWindows,
    main,
    until,
    call,
    original,
    records,
    user,
    state,
    placementStatePath,
    placementApp,
  } = suiteContext;

  suiteContext.result = await guarded("resize below minimum", () =>
    windowOp({
      operation: "set_frame",
      windowId: constrained.windowNumber,
      width: 200,
      height: 150,
    }),
  );
  check(
    "app minimum size is reported as a mismatch",
    !suiteContext.result.matched &&
      (suiteContext.result.after.frame as Rect).width >= 400 &&
      (suiteContext.result.after.frame as Rect).height >= 300 &&
      near(
        suiteContext.result.after.frame as Rect,
        byTitle(await fixtureState(), "Constrained").frame,
      ),
    suiteContext.result,
  );
  suiteContext.result = await guarded("resize above maximum", () =>
    windowOp({
      operation: "set_frame",
      windowId: constrained.windowNumber,
      width: 1200,
      height: 900,
    }),
  );
  check(
    "app maximum size is reported as a mismatch",
    !suiteContext.result.matched &&
      (suiteContext.result.after.frame as Rect).width <= 700 &&
      (suiteContext.result.after.frame as Rect).height <= 500,
    suiteContext.result,
  );
  const fixed = byTitle(initial, "Fixed");
  await guarded("non-resizable refusal", () =>
    windowOp(
      { operation: "set_frame", windowId: fixed.windowNumber, width: 600 },
      "window_not_resizable",
    ),
  );
  check(
    "refused resize changed nothing",
    near(byTitle(await fixtureState(), "Fixed").frame, fixed.frame),
  );
  suiteContext.result = await guarded("move non-resizable window", () =>
    windowOp({
      operation: "set_frame",
      windowId: fixed.windowNumber,
      x: fixed.frame.x + 25,
    }),
  );
  check(
    "non-resizable window still moves",
    suiteContext.result.matched,
    suiteContext.result,
  );
  const farRight =
    Math.max(...displays.map((d) => d.bounds.x + d.bounds.width)) + 400;
  const beforeOffscreen = byTitle(await fixtureState(), "Fixed").frame;
  await guarded("off-screen refusal", () =>
    windowOp(
      { operation: "set_frame", windowId: fixed.windowNumber, x: farRight },
      "frame_offscreen",
    ),
  );
  const afterOffscreen = byTitle(await fixtureState(), "Fixed").frame;
  check(
    "off-screen refusal left the target frame unchanged",
    near(afterOffscreen, beforeOffscreen, 0),
    { beforeOffscreen, afterOffscreen },
  );
  await windowOp({ operation: "set_frame", x: 10 }, "window_required");
  const foreignWindow = layoutWindows.find(
    (w) => w.pid !== suiteContext.fixturePid,
  );
  assert.ok(foreignWindow, "another app's window for the ownership refusal");
  await windowOp(
    { operation: "get", windowId: foreignWindow.windowId },
    "window_not_found",
  );
  await windowOp(
    {
      operation: "move_to_display",
      windowId: main.windowNumber,
      displayId: 987654,
    },
    "display_not_found",
  );

  // Move to another display and back, keeping the relative position.
  const home = displays.find((d) => d.displayId === main.screen);
  const away = displays.find((d) => d.displayId !== main.screen);
  if (home && away) {
    suiteContext.result = await guarded("move to the other display", () =>
      windowOp({
        operation: "move_to_display",
        windowId: main.windowNumber,
        displayId: away.displayId,
      }),
    );
    suiteContext.fixture = await until(
      fixtureState,
      (s) => byTitle(s, "Topology Main").screen === away.displayId,
      "fixture reports the other display",
    );
    const moved = await call("macos_layout", { limit: 1000 });
    const movedRow = (moved.windows as typeof layoutWindows).find(
      (w) => w.windowId === main.windowNumber,
    );
    check(
      "window is on the other display",
      Boolean(
        suiteContext.result.onTargetDisplay &&
          suiteContext.result.matched &&
          movedRow?.displayId === away.displayId &&
          suiteContext.result.after.displayId === away.displayId,
      ),
      {
        result: suiteContext.result,
        movedRow,
        fixture: byTitle(suiteContext.fixture, "Topology Main"),
      },
    );
    // If the other display currently shows a full-screen Space, macOS puts the window on that
    // display's desktop Space, which is not shown; the result must say so.
    const awaySpace = (
      moved.spaces as {
        displays: {
          displayIds: number[];
          currentSpaceFullScreen: boolean;
          spaces: { spaceId: number; kind: string }[];
        }[];
      }
    ).displays.find((d) => d.displayIds.includes(away.displayId));
    const hidden = awaySpace?.currentSpaceFullScreen === true;
    check(
      "Space placement on the other display is reported",
      hidden
        ? (suiteContext.result as unknown as { hiddenSpace?: boolean })
            .hiddenSpace === true &&
            movedRow?.onScreen === false &&
            (movedRow?.spaceIds ?? []).every((id) =>
              awaySpace?.spaces.some(
                (space) => space.spaceId === id && space.kind === "desktop",
              ),
            )
        : movedRow?.onScreen === true &&
            (suiteContext.result as unknown as { hiddenSpace?: boolean })
              .hiddenSpace === false,
      { hidden, movedRow, awaySpace },
    );
    suiteContext.result = await guarded("move back", () =>
      windowOp({
        operation: "move_to_display",
        windowId: main.windowNumber,
        displayId: home.displayId,
      }),
    );
    check(
      "window is back on its display",
      Boolean(suiteContext.result.onTargetDisplay),
      suiteContext.result,
    );
    await guarded("restore exact frame", () =>
      windowOp({
        operation: "set_frame",
        windowId: main.windowNumber,
        ...original,
      }),
    );
    suiteContext.fixture = await until(
      fixtureState,
      (s) => near(byTitle(s, "Topology Main").frame, original),
      "fixture reports the original frame",
    );
    check(
      "round trip restores the frame",
      byTitle(suiteContext.fixture, "Topology Main").screen === home.displayId,
    );
  } else
    records.push({ skipped: "move_to_display: only one display attached" });

  // Smart placement: the user's focus display and the agent display.
  const placementLayout = await call("macos_layout", { limit: 1000 });
  const focusDisplay = placementLayout.userFocusDisplay as number | null;
  const agentDisplay = placementLayout.agentDisplay as number | null;
  const placementInfo = placementLayout.placement as {
    userFocusSource: string;
    reason: string;
  };
  const placementUser = placementLayout.user as typeof user;
  const expectedFocus =
    placementInfo.userFocusSource === "focused_window"
      ? placementUser.focusedWindow?.displayId
      : placementInfo.userFocusSource === "pointer"
        ? placementUser.pointerDisplayId
        : displays.find((d) => d.isMain)?.displayId;
  check(
    "user focus display follows the focused window, else the pointer",
    focusDisplay === expectedFocus &&
      (displays.length > 1
        ? agentDisplay !== null && agentDisplay !== focusDisplay
        : agentDisplay === null),
    { focusDisplay, agentDisplay, placementInfo, user: placementUser },
  );
  records.push({
    placementScenario: { focusDisplay, agentDisplay, placementInfo },
  });
  // An app the agent launches opens its windows on the agent display, never activated.
  const placementState = () => state(placementStatePath);
  const placementWindowsOn = (s: FixtureState, display: number | null) =>
    s.windows?.length > 0 &&
    s.windows.every((w) => display === null || w.screen === display);
  const started = await guarded(
    "start app with placement",
    async () => {
      const launch = await call("macos_start_app", { app: placementApp });
      suiteContext.placementPid = Number((launch.app as { pid: number }).pid);
      await until(
        placementState,
        (s) =>
          s.windows?.length === 3 &&
          (agentDisplay === null || placementWindowsOn(s, agentDisplay)),
        "placement fixture windows on the agent display",
        15000,
      );
      return launch;
    },
    { spaces: true },
  );
  return {
    fixed,
    placementLayout,
    focusDisplay,
    agentDisplay,
    placementState,
    started,
  };
}
