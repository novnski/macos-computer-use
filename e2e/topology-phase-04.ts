import type {
  FixtureState,
  FixtureWindow,
  Rect,
  WindowJSON,
} from "./topology.js";
import type { Mutation } from "./topology-phase-02.js";
export async function phase4(suiteContext: {
  started: Record<string, unknown>;
  call: typeof import("./topology.js").call;
  placementApp: typeof import("./topology.js").placementApp;
  check: typeof import("./topology.js").check;
  placementLayout: Record<string, unknown>;
  agentDisplay: number | null;
  placementState: () => Promise<FixtureState>;
  displays: {
    displayId: number;
    bounds: Rect;
    visibleFrame: Rect | null;
    scale: number;
    isMain: boolean;
    name: string;
    currentSpaceId?: number;
  }[];
  focusDisplay: number | null;
  placementPid: typeof import("./topology.js").placementPid;
  records: typeof import("./topology.js").records;
  guarded: <T>(
    label: string,
    body: () => Promise<T>,
    options?: {
      spaces?: boolean;
      targetActivates?: boolean;
      spaceSwitch?: boolean;
    },
  ) => Promise<T>;
  placementStatePath: typeof import("./topology.js").placementStatePath;
  until: typeof import("./topology.js").until;
  near: typeof import("./topology.js").near;
  skipped: typeof import("./topology.js").skipped;
  byTitle: (s: FixtureState, title: string) => FixtureWindow;
  fixtureState: typeof import("./topology.js").fixtureState;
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
  main: FixtureWindow;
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
  twinB: FixtureWindow;
  fixture: FixtureState;
  twinA: FixtureWindow;
}) {
  const {
    started,
    call,
    placementApp,
    check,
    placementLayout,
    agentDisplay,
    placementState,
    displays,
    focusDisplay,
    records,
    guarded,
    placementStatePath,
    until,
    near,
    skipped,
    byTitle,
    fixtureState,
    windowOp,
    main,
    twinB,
    twinA,
  } = suiteContext;

  const startPlacement = started.placement as {
    active: boolean;
    fresh: boolean;
    hiddenSpace?: boolean;
    decision?: { agentDisplay: number | null };
    reason?: string;
  };
  // A window-created wait right after macos_start_app counts the windows opened since the start.
  // These three opened before the wait, which used to wait out its whole timeout (fbb548ca).
  const createdSinceStart = await call("macos_wait", {
    app: placementApp,
    conditions: [{ kind: "window", event: "created" }],
    timeoutMs: 3000,
    observe: false,
  });
  const sinceStart = (
    createdSinceStart.conditions as { detail?: { since?: string } }[]
  )[0];
  check(
    "a window-created wait right after start_app counts windows opened since the start",
    createdSinceStart.matched === true &&
      sinceStart?.detail?.since === "start_app",
    createdSinceStart,
  );
  // Taken once: the next wait compares with the windows open when it starts.
  await call(
    "macos_wait",
    {
      app: placementApp,
      conditions: [{ kind: "window", event: "created" }],
      timeoutMs: 500,
      observe: false,
    },
    "wait_timeout",
  );
  // The agent display shows a full-screen Space: the windows go to its hidden desktop Space,
  // and every result says so.
  const agentShowsFullScreen =
    (
      placementLayout.displays as {
        displayId: number;
        currentSpaceFullScreen?: boolean;
      }[]
    ).find((d) => d.displayId === agentDisplay)?.currentSpaceFullScreen ===
    true;
  if (agentDisplay !== null) {
    const after = await call("macos_layout", { limit: 1000 });
    const placedIds = (await placementState()).windows.map(
      (w) => w.windowNumber,
    );
    const placedRows = (
      after.windows as { windowId: number; hiddenSpace?: boolean }[]
    ).filter((w) => placedIds.includes(w.windowId));
    const hiddenList = (after.placement as { hiddenSpaceWindows: number[] })
      .hiddenSpaceWindows;
    check(
      "hiddenSpace reported by start_app and macos_layout",
      startPlacement.hiddenSpace === agentShowsFullScreen &&
        placedRows.length === 3 &&
        placedRows.every(
          (w) =>
            w.hiddenSpace === agentShowsFullScreen &&
            hiddenList.includes(w.windowId) === agentShowsFullScreen,
        ),
      { startPlacement, placedRows, hiddenList, agentShowsFullScreen },
    );
  }
  check(
    "fresh launch places every window, including a late one",
    displays.length > 1
      ? startPlacement.active &&
          startPlacement.fresh &&
          startPlacement.decision?.agentDisplay === agentDisplay
      : !startPlacement.active && startPlacement.reason === "single_display",
    started,
  );
  check(
    "placed app was never activated",
    (await placementState()).active === false,
  );
  if (agentDisplay !== null && focusDisplay !== null) {
    const watch = (
      (
        (await call("macos_layout", { limit: 1 })).placement as {
          watches: {
            pid: number;
            events: { event: string; windowId: number }[];
          }[];
        }
      ).watches ?? []
    ).find((w) => w.pid === suiteContext.placementPid);
    records.push({ placementWatch: watch });
    check(
      "watcher handled all three windows",
      (watch?.events.filter((e) => ["moved", "kept"].includes(e.event))
        .length ?? 0) === 3,
      watch,
    );
    // An app that is already running keeps its existing windows where they are.
    const first = (await placementState()).windows[0];
    await guarded("user window moved back to the focus display", () =>
      call("macos_window", {
        app: String(suiteContext.placementPid),
        operation: "move_to_display",
        windowId: first.windowNumber,
        displayId: focusDisplay,
      }),
    );
    const again = await call("macos_start_app", { app: placementApp });
    const againPlacement = again.placement as {
      fresh: boolean;
      preexistingWindows: number;
    };
    check(
      "relaunching a running app keeps its existing windows",
      Number((again.app as { pid: number }).pid) ===
        suiteContext.placementPid &&
        againPlacement.fresh === false &&
        againPlacement.preexistingWindows === 3,
      again,
    );
    await Bun.write(`${placementStatePath}.cmd`, "open");
    const opened = await until(
      placementState,
      (s) =>
        s.windows?.length === 4 &&
        s.windows[3].screen === agentDisplay &&
        s.windows[0].screen === focusDisplay,
      "only the new window moves to the agent display",
      15000,
    );
    await Bun.sleep(1500);
    check(
      "pre-existing window stayed on the focus display",
      (await placementState()).windows[0].screen === focusDisplay &&
        near(
          (await placementState()).windows[0].frame,
          opened.windows[0].frame,
        ),
    );
  } else
    skipped.push(
      "placement moves: only one display, windows stay where they open",
    );
  // The same policy on demand for a target window.
  if (agentDisplay !== null) {
    const homeFrame = byTitle(await fixtureState(), "Topology Main").frame;
    const toAgent = (await guarded("move to the agent display", () =>
      windowOp({
        operation: "move_to_agent_display",
        windowId: main.windowNumber,
      }),
    )) as Mutation & {
      targetDisplayId?: number;
      placement?: { agentDisplay: number };
    };
    check(
      "move_to_agent_display uses the agent display",
      toAgent.onTargetDisplay === true &&
        toAgent.targetDisplayId === toAgent.placement?.agentDisplay &&
        toAgent.targetDisplayId !== focusDisplay,
      toAgent,
    );
    await guarded("move back from the agent display", () =>
      windowOp({
        operation: "set_frame",
        windowId: main.windowNumber,
        ...homeFrame,
      }),
    );
    await until(
      fixtureState,
      (s) => near(byTitle(s, "Topology Main").frame, homeFrame),
      "frame restored after the agent display",
    );
  } else
    await windowOp(
      { operation: "move_to_agent_display", windowId: main.windowNumber },
      "no_agent_display",
    );

  // Minimize and restore one twin.
  suiteContext.result = await guarded("minimize", () =>
    windowOp({ operation: "minimize", windowId: twinB.windowNumber }),
  );
  suiteContext.fixture = await until(
    fixtureState,
    (s) => byTitle(s, "Twin B").minimized,
    "fixture minimized",
  );
  check(
    "minimize read back",
    suiteContext.result.matched &&
      suiteContext.result.after.minimized &&
      byTitle(suiteContext.fixture, "Twin A").minimized === false,
    suiteContext.result,
  );
  await windowOp(
    { operation: "set_frame", windowId: twinB.windowNumber, x: 100 },
    "window_minimized",
  );
  suiteContext.result = await guarded("unminimize", () =>
    windowOp({ operation: "unminimize", windowId: twinB.windowNumber }),
  );
  suiteContext.fixture = await until(
    fixtureState,
    (s) => !byTitle(s, "Twin B").minimized,
    "fixture restored",
  );
  check(
    "unminimize restores the frame",
    suiteContext.result.matched &&
      near(byTitle(suiteContext.fixture, "Twin B").frame, twinB.frame),
    suiteContext.result,
  );

  // Raise within the app, without activating it.
  suiteContext.result = await guarded("raise", () =>
    windowOp({ operation: "raise", windowId: twinA.windowNumber }),
  );
  suiteContext.fixture = await fixtureState();
  const raised = suiteContext.result as Mutation & {
    becameMain?: boolean;
    frontWithinApp?: boolean;
  };
  return { raised };
}
