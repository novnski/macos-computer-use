import type {
  FixtureState,
  FixtureWindow,
  Rect,
  WindowJSON,
} from "./topology.js";
export async function phase5(suiteContext: {
  fixture: FixtureState;
  check: typeof import("./topology.js").check;
  raised: {
    status: string;
    matched: boolean;
    settled: boolean;
    after: WindowJSON;
    before: WindowJSON;
    onTargetDisplay?: boolean;
    frontmost: { changed: boolean };
    appWindowOrder?: number[];
    closed?: boolean;
  } & { becameMain?: boolean; frontWithinApp?: boolean };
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
  twinA: FixtureWindow;
  records: typeof import("./topology.js").records;
  foreground: typeof import("./topology.js").foreground;
  byTitle: (s: FixtureState, title: string) => FixtureWindow;
  fixtureState: typeof import("./topology.js").fixtureState;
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
  main: FixtureWindow;
  until: typeof import("./topology.js").until;
  near: typeof import("./topology.js").near;
  skipped: typeof import("./topology.js").skipped;
  fixed: FixtureWindow;
  initial: FixtureState;
  call: typeof import("./topology.js").call;
  app: string;
  twinB: FixtureWindow;
  client: typeof import("./topology.js").client;
  displays: {
    displayId: number;
    bounds: Rect;
    visibleFrame: Rect | null;
    scale: number;
    isMain: boolean;
    name: string;
    currentSpaceId?: number;
  }[];
}) {
  const {
    check,
    raised,
    twinA,
    records,
    foreground,
    byTitle,
    fixtureState,
    guarded,
    windowOp,
    main,
    until,
    near,
    skipped,
    fixed,
    initial,
    call,
    app,
    twinB,
    client,
    displays,
  } = suiteContext;

  // The fixture's own window list is the ground truth for the reported order.
  const fixtureFront = suiteContext
    .fixture!.windows.filter((w) => w.order >= 0)
    .sort((a, b) => a.order - b.order)[0];
  check(
    "raise makes the window the app's main window and reports the real order",
    raised.becameMain === true &&
      suiteContext.result.after.windowId === twinA.windowNumber &&
      raised.frontWithinApp ===
        (suiteContext.result.appWindowOrder?.[0] === twinA.windowNumber) &&
      raised.frontWithinApp ===
        (fixtureFront?.windowNumber === twinA.windowNumber) &&
      suiteContext.result.matched === raised.frontWithinApp &&
      !suiteContext.fixture.active,
    { result: suiteContext.result, fixtureFront },
  );
  records.push({
    raise: raised.frontWithinApp
      ? "on-screen order changed"
      : "background app: main window changed, on-screen order unchanged",
  });

  // Full screen in and out: creates and switches to a new Space on the user's display.
  if (foreground) {
    const mainBeforeFull = byTitle(await fixtureState(), "Topology Main").frame;
    suiteContext.result = await guarded(
      "enter full screen",
      () =>
        windowOp({
          operation: "enter_full_screen",
          windowId: main.windowNumber,
          allowSpaceSwitch: true,
        }),
      { targetActivates: true, spaceSwitch: true },
    );
    suiteContext.fixture = await until(
      fixtureState,
      (s) => byTitle(s, "Topology Main").fullScreen,
      "fixture full screen",
      10000,
    );
    check(
      "full screen entered",
      suiteContext.result.matched && suiteContext.result.after.fullScreen,
      suiteContext.result,
    );
    await windowOp(
      { operation: "set_frame", windowId: main.windowNumber, x: 10 },
      "window_full_screen",
    );
    suiteContext.result = await guarded(
      "exit full screen",
      () =>
        windowOp({
          operation: "exit_full_screen",
          windowId: main.windowNumber,
          allowSpaceSwitch: true,
        }),
      { spaceSwitch: true },
    );
    suiteContext.fixture = await until(
      fixtureState,
      (s) => !byTitle(s, "Topology Main").fullScreen,
      "fixture windowed",
      10000,
    );
    suiteContext.fixture = await until(
      fixtureState,
      (s) => near(byTitle(s, "Topology Main").frame, mainBeforeFull, 2),
      `frame restored after full screen (before: ${JSON.stringify(mainBeforeFull)})`,
      5000,
    );
    check(
      "full screen exited",
      suiteContext.result.matched && !suiteContext.result.after.fullScreen,
      suiteContext.result,
    );
  } else
    skipped.push(
      "enter/exit full screen: switches the display to a new Space; set MACOS_COMPUTER_USE_E2E_FOREGROUND=1",
    );
  // Without explicit consent full screen is refused before anything changes.
  await guarded("full screen without consent", () =>
    windowOp(
      { operation: "enter_full_screen", windowId: main.windowNumber },
      "space_switch_not_allowed",
    ),
  );
  check(
    "refused full screen changed nothing",
    !byTitle(await fixtureState(), "Topology Main").fullScreen,
  );
  await guarded("full screen unsupported", () =>
    windowOp(
      { operation: "enter_full_screen", windowId: fixed.windowNumber },
      "full_screen_unsupported",
    ),
  );

  // Close through the AX close button only.
  const closable = byTitle(initial, "Closable");
  suiteContext.result = await guarded("close", () =>
    windowOp({ operation: "close", windowId: closable.windowNumber }),
  );
  suiteContext.fixture = await until(
    fixtureState,
    (s) => s.closed.includes("Closable"),
    "fixture closed the window",
  );
  check(
    "close read back",
    suiteContext.result.closed === true,
    suiteContext.result,
  );

  // R5 in the observation path. Observation starts the capture indicator (ScreenCaptureKit),
  // which can raise macOS's periodic capture consent alert, so it runs after the focus checks.
  const observed = await call("macos_observe", { app });
  const observedWindows = observed.windows as {
    windowId: number;
    match: string;
  }[];
  check(
    "observation lists each twin once by exact ID",
    [twinA, twinB].every(
      (twin) =>
        observedWindows.filter(
          (w) => w.windowId === twin.windowNumber && w.match === "window_id",
        ).length === 1,
    ),
    observedWindows,
  );
  // The cua bindings expose the same data.
  const js = await client.callTool({
    name: "js",
    arguments: {
      code: `const t = await cua.getApp(${JSON.stringify(app)}); const ws = await t.getWindows({emit:false}); const l = await cua.getLayout({emit:false}); nodeRepl.write(JSON.stringify({ws: ws.map(w => [w.windowId, w.title]), displays: l.displays.length}))`,
    },
  });
  const jsText = (js.content as { type: string; text?: string }[])
    .map((item) => item.text ?? "")
    .join("\n");
  records.push({ name: "js", output: jsText.slice(-2000) });
  const jsResult = JSON.parse(
    jsText.slice(jsText.lastIndexOf('{"ws"'), jsText.lastIndexOf("}") + 1),
  ) as { ws: [number, string][]; displays: number };
  check(
    "cua getWindows/getLayout",
    jsResult.displays === displays.length &&
      [twinA, twinB].every((twin) =>
        jsResult.ws.some(
          ([id, title]) => id === twin.windowNumber && title === twin.title,
        ),
      ),
    jsResult,
  );
}
