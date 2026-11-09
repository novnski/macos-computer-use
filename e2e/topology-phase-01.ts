import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { assertUserFocusKept } from "./focus-guard.js";
import { assertPrivateForegroundPolicy } from "./foreground-policy-file.js";
import type { FixtureState, Rect, Snapshot, WindowJSON } from "./topology.js";
export async function phase1(suiteContext: {
  call: typeof import("./topology.js").call;
  workerPid: typeof import("./topology.js").workerPid;
  outcome: typeof import("./topology.js").outcome;
  suiteFrontmostBefore: typeof import("./topology.js").suiteFrontmostBefore;
  restoreApp: typeof import("./topology.js").restoreApp;
  foreground: typeof import("./topology.js").foreground;
  frontApp: typeof import("./topology.js").frontApp;
  frontStatePath: typeof import("./topology.js").frontStatePath;
  frontPid: typeof import("./topology.js").frontPid;
  until: typeof import("./topology.js").until;
  state: typeof import("./topology.js").state;
  skipped: typeof import("./topology.js").skipped;
  fixtureApp: typeof import("./topology.js").fixtureApp;
  fixtureStatePath: typeof import("./topology.js").fixtureStatePath;
  fixturePid: typeof import("./topology.js").fixturePid;
  fixtureState: typeof import("./topology.js").fixtureState;
  check: typeof import("./topology.js").check;
  userFront: typeof import("./topology.js").userFront;
  snapshot: typeof import("./topology.js").snapshot;
  dir: typeof import("./topology.js").dir;
  near: typeof import("./topology.js").near;
}) {
  const {
    call,
    foreground,
    frontApp,
    frontStatePath,
    until,
    state,
    skipped,
    fixtureApp,
    fixtureStatePath,
    fixtureState,
    check,
    userFront,
    snapshot,
    dir,
    near,
  } = suiteContext;

  const permissions = await call("macos_permissions");
  suiteContext.workerPid = Number(permissions.pid);
  if (permissions.accessibility !== true) {
    suiteContext.outcome = "blocked";
    throw new Error(
      "Accessibility permission is missing for the build worker; UI verification blocked",
    );
  }
  suiteContext.suiteFrontmostBefore = Number(permissions.frontmostPid);
  const apps = (await call("macos_list_apps")).apps as {
    bundleId: string;
    isFrontmost: boolean;
  }[];
  suiteContext.restoreApp = apps.find((item) => item.isFrontmost)?.bundleId;
  let frontWindowIds: number[] = [];
  let beforeActivation: ReturnType<typeof snapshot> | undefined;
  // Launched without activation; the companion exists only to be made frontmost.
  if (foreground) {
    assertPrivateForegroundPolicy(permissions);
    execFileSync("open", ["-g", "-n", frontApp, "--args", frontStatePath]);
    suiteContext.frontPid = (
      await until(
        () => state(frontStatePath),
        (v) =>
          v.pid > 0 &&
          v.windows?.length === 2 &&
          v.windows.every(
            (window) => window.windowNumber > 0 && window.visible,
          ),
        "front fixture started",
      )
    ).pid;
  } else
    skipped.push(
      "companion app made frontmost: the user's own frontmost app is kept and must not change",
    );
  execFileSync("open", ["-g", "-n", fixtureApp, "--args", fixtureStatePath]);
  suiteContext.fixturePid = (
    await until(
      fixtureState,
      (v) =>
        v.pid > 0 &&
        v.windows?.length === 6 &&
        v.windows.every((w) => w.windowNumber > 0 && w.visible),
      "topology fixture started",
    )
  ).pid;
  const app = String(suiteContext.fixturePid);
  if (foreground) {
    frontWindowIds = (await state(frontStatePath)).windows.map(
      (window) => window.windowNumber,
    );
    const fixtureIds = (await fixtureState()).windows.map(
      (window) => window.windowNumber,
    );
    const expectedWindowIds = [...frontWindowIds, ...fixtureIds];
    const before: Snapshot = await until(
      async () => snapshot(),
      (value) =>
        expectedWindowIds.every((id) => value.onScreenWindowOrder.includes(id)),
      "both fixture apps publish every window to the window server",
    );
    beforeActivation = before;
    const order = before.onScreenWindowOrder;
    check(
      "a companion window starts behind a topology fixture window",
      before.frontmostPid !== suiteContext.frontPid &&
        [...frontWindowIds, ...fixtureIds].every((id) => order.includes(id)) &&
        frontWindowIds.some((id) =>
          fixtureIds.some((other) => order.indexOf(id) > order.indexOf(other)),
        ),
      { order, frontWindowIds, fixtureIds, frontmostPid: before.frontmostPid },
    );
    const activation = await call("macos_activate_app", {
      app: String(suiteContext.frontPid),
    });
    check(
      "explicit activation is confirmed",
      activation.confirmed === true,
      activation,
    );
    await until(
      () => call("macos_permissions"),
      (v) => v.frontmostPid === suiteContext.frontPid,
      "front fixture is frontmost",
    );
    await until(
      () => state(frontStatePath),
      (v) => v.active && v.windows[0]?.windowNumber === frontWindowIds[0],
      "the same front fixture became active",
    );
    const currentApps = (await call("macos_list_apps")).apps as {
      pid: number;
      isFrontmost: boolean;
    }[];
    const frontmostApps = currentApps.filter((item) => item.isFrontmost);
    check(
      "the live app inventory names only the activated companion as frontmost",
      frontmostApps.length === 1 &&
        frontmostApps[0]?.pid === suiteContext.frontPid,
      frontmostApps,
    );
    const frontmostWindow = await call("macos_window", {
      app: "frontmost",
      operation: "get",
    });
    check(
      "frontmost resolves to the same companion",
      (frontmostWindow.app as { pid?: number } | undefined)?.pid ===
        suiteContext.frontPid,
      frontmostWindow.app,
    );
  }
  // The app that must stay frontmost through every window operation.
  const keptFront = foreground
    ? suiteContext.frontPid
    : suiteContext.suiteFrontmostBefore;
  const afterLaunch = Number((await call("macos_permissions")).frontmostPid);
  check(
    "background launch did not activate the fixture",
    afterLaunch !== suiteContext.fixturePid,
    { afterLaunch, keptFront },
  );
  if (!foreground) assertUserFocusKept(userFront, "fixture launch");
  // AX publishes the windows shortly after the process starts.
  await until(
    () => call("macos_window", { app, operation: "get" }),
    (v) =>
      (v.windows as WindowJSON[]).filter((w) => w.windowId !== null).length ===
      6,
    "six fixture windows resolved through Accessibility",
  );
  const initial = await fixtureState();
  const byTitle = (s: FixtureState, title: string) => {
    const found = s.windows.find((w) => w.title === title);
    assert.ok(found, `fixture window ${title}`);
    return found;
  };
  await state(frontStatePath);

  // Layout shape against an independent NSScreen/CGWindowList read in the fixture process.
  const oracle = snapshot();
  const layout = await call("macos_layout", { limit: 1000 });
  await writeFile(resolve(dir, "layout.json"), JSON.stringify(layout, null, 2));
  const displays = layout.displays as {
    displayId: number;
    bounds: Rect;
    visibleFrame: Rect | null;
    scale: number;
    isMain: boolean;
    name: string;
    currentSpaceId?: number;
  }[];
  check(
    "display count matches NSScreen",
    displays.length === oracle.screens.length,
    {
      displays: displays.length,
      screens: oracle.screens.length,
    },
  );
  check(
    "exactly one main display",
    displays.filter((d) => d.isMain).length === 1,
  );
  for (const screen of oracle.screens) {
    const display = displays.find((d) => d.displayId === screen.displayId);
    check(
      `display ${screen.displayId} bounds and visible frame`,
      Boolean(
        display &&
          near(display.bounds, screen.frame) &&
          display.visibleFrame &&
          near(display.visibleFrame, screen.visibleFrame) &&
          display.scale === screen.scale,
      ),
      { display, screen },
    );
    const v = display?.visibleFrame as Rect;
    const b = display?.bounds as Rect;
    check(
      `display ${screen.displayId} visible frame inside bounds`,
      v.x >= b.x - 0.5 &&
        v.y >= b.y - 0.5 &&
        v.x + v.width <= b.x + b.width + 0.5 &&
        v.y + v.height <= b.y + b.height + 0.5,
    );
  }
  const spaces = layout.spaces as {
    available: boolean;
    displays: { displayIds: number[]; currentSpaceId: number }[];
  };
  check(
    "Spaces read per display (private SkyLight API present here)",
    spaces.available &&
      displays.every((d) =>
        spaces.displays.some((s) => s.displayIds.includes(d.displayId)),
      ),
    spaces,
  );
  const layoutWindows = layout.windows as {
    windowId: number;
    pid: number;
    bounds: Rect;
    displayId: number | null;
    zIndex: number | null;
    spaceIds: number[] | null;
    onScreen: boolean;
  }[];
  for (const w of initial.windows) {
    const row = layoutWindows.find((item) => item.windowId === w.windowNumber);
    check(
      `layout lists ${w.title} on its display`,
      Boolean(
        row &&
          row.pid === suiteContext.fixturePid &&
          near(row.bounds, w.frame) &&
          row.displayId === w.screen &&
          row.onScreen &&
          (row.spaceIds?.length ?? 0) > 0,
      ),
      { row, fixture: w },
    );
  }
  const user = layout.user as {
    frontmostApp: { pid: number };
    focusedWindow: {
      windowId: number;
      displayId: number;
      source: string;
    } | null;
    pointer: { x: number; y: number };
    pointerDisplayId: number | null;
  };
  if (foreground) {
    const front = await state(frontStatePath);
    assert.ok(beforeActivation);
    assert.deepEqual(oracle.pointer, beforeActivation.pointer);
    for (const id of frontWindowIds) {
      const before: Snapshot["windows"][number] | undefined =
        beforeActivation.windows.find((window) => window.windowId === id);
      const after = oracle.windows.find((window) => window.windowId === id);
      assert.ok(before && after);
      assert.deepEqual(after.bounds, before.bounds);
    }
    const frontRow = layoutWindows.find(
      (item) => item.windowId === front.windows[0].windowNumber,
    );
    const expectedWindows = [
      ...frontWindowIds,
      ...initial.windows.map((window) => window.windowNumber),
    ];
    const windowServerOrder = oracle.onScreenWindowOrder.filter((id) =>
      expectedWindows.includes(id),
    );
    const layoutOrder = layoutWindows
      .filter(
        (row) => expectedWindows.includes(row.windowId) && row.zIndex != null,
      )
      .sort((left, right) => (left.zIndex ?? 0) - (right.zIndex ?? 0))
      .map((row) => row.windowId);
    check(
      "both original front fixture windows are above every topology fixture window",
      oracle.frontmostPid === suiteContext.frontPid &&
        front.windows.length === frontWindowIds.length &&
        front.windows.every(
          (window, index) => window.windowNumber === frontWindowIds[index],
        ) &&
        windowServerOrder.length === expectedWindows.length &&
        windowServerOrder
          .slice(0, frontWindowIds.length)
          .every((id) => frontWindowIds.includes(id)) &&
        layoutOrder.length === windowServerOrder.length &&
        layoutOrder.every((id, index) => id === windowServerOrder[index]),
      {
        expectedWindows,
        windowServerOrder,
        layoutOrder,
        frontmostPid: oracle.frontmostPid,
      },
    );
    check(
      "front fixture window is above every topology fixture window",
      initial.windows.every((w) => {
        const z = layoutWindows.find(
          (item) => item.windowId === w.windowNumber,
        )?.zIndex;
        return z != null && frontRow?.zIndex != null && frontRow.zIndex < z;
      }),
      {
        front: { windowId: frontRow?.windowId, zIndex: frontRow?.zIndex },
        frontState: front.windows[0],
        fixture: initial.windows.map((w) => ({
          title: w.title,
          zIndex: layoutWindows.find((item) => item.windowId === w.windowNumber)
            ?.zIndex,
        })),
      },
    );
    const keyWindows = front.windows.filter((window) => window.key);
    check(
      "user frontmost app and focused window",
      user.frontmostApp.pid === suiteContext.frontPid &&
        keyWindows.length === 1 &&
        user.focusedWindow?.windowId === keyWindows[0]?.windowNumber &&
        user.focusedWindow?.source === "accessibility",
      { user, keyWindows },
    );
  } else {
    // The user's own app: its focused window, when it has one, is one of its listed windows.
    const focusedRow = layoutWindows.find(
      (item) => item.windowId === user.focusedWindow?.windowId,
    );
    check(
      "user frontmost app and focused window",
      user.frontmostApp.pid === keptFront &&
        (user.focusedWindow === null || focusedRow?.pid === keptFront),
      { user, focusedRow },
    );
  }
  const pointerScreen = oracle.screens.find(
    (s) =>
      oracle.pointer.x >= s.frame.x &&
      oracle.pointer.x < s.frame.x + s.frame.width &&
      oracle.pointer.y >= s.frame.y &&
      oracle.pointer.y < s.frame.y + s.frame.height,
  );
  check(
    "pointer display",
    user.pointerDisplayId === (pointerScreen?.displayId ?? null),
    { user, pointer: oracle.pointer },
  );
  const small = await call("macos_layout", { limit: 3 });
  check(
    "layout output is bounded",
    (small.windows as unknown[]).length === 3 && small.truncated === true,
  );

  // R5: identical frames resolve to exact window IDs.
  const twinA = byTitle(initial, "Twin A");
  const twinB = byTitle(initial, "Twin B");
  check(
    "twins really share one frame",
    near(twinA.frame, twinB.frame, 0) &&
      twinA.windowNumber !== twinB.windowNumber,
    { twinA, twinB },
  );
  return { app, initial, byTitle, displays, layoutWindows, user, twinA, twinB };
}
