export type Mutation = {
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

import { assertUserFocusKept, frontmostApp } from "./focus-guard.js";
import type {
  FixtureState,
  FixtureWindow,
  Rect,
  WindowJSON,
} from "./topology.js";
export async function phase2(suiteContext: {
  twinA: FixtureWindow;
  twinB: FixtureWindow;
  call: typeof import("./topology.js").call;
  app: string;
  check: typeof import("./topology.js").check;
  fixturePid: typeof import("./topology.js").fixturePid;
  frontPid: typeof import("./topology.js").frontPid;
  workerPid: typeof import("./topology.js").workerPid;
  placementPid: typeof import("./topology.js").placementPid;
  foreground: typeof import("./topology.js").foreground;
  records: typeof import("./topology.js").records;
  until: typeof import("./topology.js").until;
  snapshot: typeof import("./topology.js").snapshot;
  fixtureState: typeof import("./topology.js").fixtureState;
  near: typeof import("./topology.js").near;
  cgRect: typeof import("./topology.js").cgRect;
  otherChanges: typeof import("./topology.js").otherChanges;
  byTitle: (s: FixtureState, title: string) => FixtureWindow;
  initial: FixtureState;
}) {
  const {
    twinA,
    twinB,
    call,
    app,
    check,
    foreground,
    records,
    until,
    snapshot,
    fixtureState,
    near,
    cgRect,
    otherChanges,
    byTitle,
    initial,
  } = suiteContext;

  for (const twin of [twinA, twinB]) {
    const got = await call("macos_window", {
      app,
      operation: "get",
      windowId: twin.windowNumber,
    });
    const window = got.window as WindowJSON;
    check(
      `${twin.title} resolves to its own AX window`,
      window.title === twin.title && window.match === "window_id",
      window,
    );
  }
  // Every mutation: the frontmost app stays frontmost, the target never activates, the pointer
  // stays put, other apps' windows keep their frames (independent CGWindowList read).
  const ownPids = () =>
    new Set([
      suiteContext.fixturePid,
      suiteContext.frontPid,
      suiteContext.workerPid,
      suiteContext.placementPid,
    ]);
  const currentSpaces = async () =>
    JSON.stringify(
      (
        (await call("macos_layout", { limit: 1 })).displays as {
          displayId: number;
          currentSpaceId?: number;
        }[]
      ).map((d) => [d.displayId, d.currentSpaceId]),
    );
  async function guarded<T>(
    label: string,
    body: () => Promise<T>,
    // spaceSwitch: full screen with allowSpaceSwitch, which changes the Space and the frontmost app.
    options: {
      spaces?: boolean;
      targetActivates?: boolean;
      spaceSwitch?: boolean;
    } = {},
  ): Promise<T> {
    let before = await call("macos_permissions");
    const focusBefore = frontmostApp();
    const spacesBefore =
      options.spaces === false || options.spaceSwitch
        ? ""
        : await currentSpaces();
    if (foreground && before.frontmostPid !== suiteContext.frontPid) {
      // A system alert (for example macOS's capture consent) can take focus between steps.
      records.push({ label, refocused: before.frontmostPid });
      await call("macos_activate_app", { app: String(suiteContext.frontPid) });
      before = await until(
        () => call("macos_permissions"),
        (v) => v.frontmostPid === suiteContext.frontPid,
        "front fixture is frontmost again",
      );
    }
    // Window Server's own windows (the menu bar backdrop) follow Space transitions; not an app's.
    // Tiny windows (a browser's link status bubble, tooltips) come and go with the user's own
    // pointer; they are not windows the user arranged.
    const appWindow = (w: {
      pid: number;
      owner?: string;
      bounds?: { Width: number; Height: number };
    }) =>
      !ownPids().has(w.pid) &&
      w.owner !== "Window Server" &&
      (w.bounds?.Height ?? 100) > 40 &&
      (w.bounds?.Width ?? 100) > 60;
    const others = snapshot().windows.filter(appWindow);
    const started = Date.now();
    const result = await body();
    const after = await call("macos_permissions");
    const elapsed = (Date.now() - started) / 1000;
    // Foreground mode owns the front; in the background the user may switch apps themselves
    // (assertUserFocusKept below fails only when a test app took the focus).
    // Entering full screen switches to the new Space, and macOS then makes the target frontmost.
    if (options.targetActivates)
      check(
        `${label}: the target became frontmost on its new Space`,
        after.frontmostPid === suiteContext.fixturePid,
        { before: before.frontmostPid, after: after.frontmostPid },
      );
    else {
      check(
        `${label}: ${foreground ? "front fixture stays frontmost" : "no fixture became frontmost"}`,
        options.spaceSwitch
          ? [suiteContext.frontPid, suiteContext.fixturePid].includes(
              Number(after.frontmostPid),
            )
          : foreground
            ? after.frontmostPid === suiteContext.frontPid
            : ![suiteContext.fixturePid, suiteContext.placementPid].includes(
                Number(after.frontmostPid),
              ),
        {
          before: before.frontmostPid,
          after: after.frontmostPid,
        },
      );
      if (!options.spaceSwitch)
        check(
          `${label}: target app never activated`,
          (await fixtureState()).active === false,
        );
    }
    if (!options.spaceSwitch)
      try {
        const kept = assertUserFocusKept(focusBefore, label);
        if (kept.userSwitched) records.push({ label, userSwitchedApps: kept });
      } catch (error) {
        check(`${label}: user focus kept`, false, String(error));
      }
    if (options.spaces !== false && !options.spaceSwitch)
      check(
        `${label}: no display switched Spaces`,
        (await currentSpaces()) === spacesBefore,
        { before: spacesBefore },
      );
    if (Number(after.secondsSinceUserPointerMove) < elapsed + 0.5)
      records.push({
        label,
        pointer: "concurrent physical pointer movement observed; not asserted",
      });
    else
      check(
        `${label}: hardware pointer unchanged`,
        JSON.stringify(after.hardwarePointer) ===
          JSON.stringify(before.hardwarePointer),
        { before: before.hardwarePointer, after: after.hardwarePointer },
      );
    // A Space transition (full screen) slides the departing Space's windows while it animates;
    // CGWindowList reports those transient positions. Compare once the window server is still.
    const othersNow = () => snapshot().windows.filter(appWindow);
    let latest = othersNow();
    for (let i = 0; i < 40; i++) {
      await Bun.sleep(150);
      const next = othersNow();
      const stable = JSON.stringify(next) === JSON.stringify(latest);
      latest = next;
      if (stable) break;
    }
    const now = new Map(latest.map((w) => [w.windowId, w]));
    const changed = others.filter((w) => {
      const later = now.get(w.windowId);
      return later && !near(cgRect(later.bounds), cgRect(w.bounds), 0);
    });
    if (changed.length)
      otherChanges.push({
        label,
        changed: changed.map((w) => ({
          ...w,
          after: now.get(w.windowId)?.bounds,
        })),
      });
    check(
      `${label}: no other app window changed frame`,
      changed.length === 0,
      changed,
    );
    return result;
  }

  const windowOp = async (args: Record<string, unknown>, error?: string) =>
    (await call(
      "macos_window",
      { app, ...args },
      error,
    )) as unknown as Mutation;

  const main = byTitle(initial, "Topology Main");
  const original = main.frame;
  // Move and resize.
  let result = await guarded("set position", () =>
    windowOp({
      operation: "set_frame",
      windowId: main.windowNumber,
      x: original.x + 40,
      y: original.y + 30,
    }),
  );
  let fixture = await until(
    fixtureState,
    (s) =>
      near(byTitle(s, "Topology Main").frame, {
        ...original,
        x: original.x + 40,
        y: original.y + 30,
      }),
    "fixture reports the moved frame",
  );
  check(
    "set position read back",
    result.matched &&
      result.settled &&
      near(result.after.frame as Rect, byTitle(fixture, "Topology Main").frame),
    result,
  );
  result = await guarded("set size", () =>
    windowOp({
      operation: "set_frame",
      windowId: main.windowNumber,
      width: 520,
      height: 340,
    }),
  );
  fixture = await until(
    fixtureState,
    (s) => byTitle(s, "Topology Main").frame.width === 520,
    "fixture reports the new size",
  );
  check(
    "set size read back",
    result.matched &&
      near(result.after.frame as Rect, byTitle(fixture, "Topology Main").frame),
    result,
  );
  // Size constraints are reported, not retried.
  const constrained = byTitle(initial, "Constrained");
  return { guarded, windowOp, main, original, result, fixture, constrained };
}
