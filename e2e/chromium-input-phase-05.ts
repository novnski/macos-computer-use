import assert from "node:assert/strict";
import type { AppType, Case, Element, Observation } from "./chromium-input.js";
export async function phase5(suiteContext: {
  key: typeof import("./chromium-input.js").key;
  establish: (
    c: Case,
  ) => Promise<{ visibility: string } | { visibility?: undefined }>;
  reset: (c: Case) => Promise<void>;
  labels: typeof import("./chromium-input.js").labels;
  appkitLabels: typeof import("./chromium-input.js").appkitLabels;
  observeApp: (app: AppType, ready?: string) => Promise<Observation>;
  locate: typeof import("./chromium-input.js").locate;
  must: typeof import("./chromium-input.js").must;
  target: typeof import("./chromium-input.js").target;
  perform: (
    c: Case,
    observation: Observation,
    element: Element,
  ) => Promise<{
    ok: boolean;
    data: Record<string, unknown>;
    error: { code: string; message: string } | undefined;
    content: (
      | {
          type: "text";
          text: string;
          annotations?:
            | {
                audience?: ("user" | "assistant")[] | undefined;
                priority?: number | undefined;
                lastModified?: string | undefined;
              }
            | undefined;
          _meta?: { [x: string]: unknown } | undefined;
        }
      | {
          type: "image";
          data: string;
          mimeType: string;
          annotations?:
            | {
                audience?: ("user" | "assistant")[] | undefined;
                priority?: number | undefined;
                lastModified?: string | undefined;
              }
            | undefined;
          _meta?: { [x: string]: unknown } | undefined;
        }
      | {
          type: "audio";
          data: string;
          mimeType: string;
          annotations?:
            | {
                audience?: ("user" | "assistant")[] | undefined;
                priority?: number | undefined;
                lastModified?: string | undefined;
              }
            | undefined;
          _meta?: { [x: string]: unknown } | undefined;
        }
      | {
          uri: string;
          name: string;
          type: "resource_link";
          description?: string | undefined;
          mimeType?: string | undefined;
          size?: number | undefined;
          annotations?:
            | {
                audience?: ("user" | "assistant")[] | undefined;
                priority?: number | undefined;
                lastModified?: string | undefined;
              }
            | undefined;
          _meta?: { [x: string]: unknown } | undefined;
          icons?:
            | {
                src: string;
                mimeType?: string | undefined;
                sizes?: string[] | undefined;
                theme?: "light" | "dark" | undefined;
              }[]
            | undefined;
          title?: string | undefined;
        }
      | {
          type: "resource";
          resource:
            | {
                uri: string;
                text: string;
                mimeType?: string | undefined;
                _meta?: { [x: string]: unknown } | undefined;
              }
            | {
                uri: string;
                blob: string;
                mimeType?: string | undefined;
                _meta?: { [x: string]: unknown } | undefined;
              };
          annotations?:
            | {
                audience?: ("user" | "assistant")[] | undefined;
                priority?: number | undefined;
                lastModified?: string | undefined;
              }
            | undefined;
          _meta?: { [x: string]: unknown } | undefined;
        }
    )[];
  }>;
  effect: (c: Case) => Promise<{
    received: boolean;
    meaningOk: boolean;
    commandSeen?: boolean;
    coercedToLeft?: boolean;
    userActivation?: boolean;
    detail: unknown;
  }>;
  placeScroller: (app: AppType) => Promise<void>;
  call: typeof import("./chromium-input.js").call;
  eventually: typeof import("./chromium-input.js").eventually;
  scrollerPosition: (
    app: AppType,
  ) => Promise<{ x: number; y: number } | { x: number; y: number }>;
  scrollStart: { x: number; y: number };
  wheelTowardEnd: (app: AppType) => Promise<{ x: number; y: number }[]>;
  testPids: () => number[];
  overtaken: (
    before: number[],
    after: number[],
    windowId: number,
  ) => number[] | "unknown";
  plan: typeof import("./chromium-input.js").plan;
  records: typeof import("./chromium-input.js").records;
  interference: typeof import("./chromium-input.js").interference;
}) {
  const {
    key,
    establish,
    reset,
    labels,
    appkitLabels,
    observeApp,
    locate,
    must,
    target,
    perform,
    effect,
    placeScroller,
    call,
    eventually,
    scrollerPosition,
    scrollStart,
    wheelTowardEnd,
    testPids,
    overtaken,
    plan,
    records,
    interference,
  } = suiteContext;

  async function runOnce(c: Case) {
    const started = Date.now();
    const row: Record<string, unknown> = { key: key(c), ...c };
    try {
      Object.assign(row, await establish(c));
      await reset(c);
      const label = (c.app === "chromium" ? labels : appkitLabels)[c.action];
      const observation = await observeApp(c.app);
      const element = locate(observation, label, c.action);
      assert.ok(element, `${label} not found in ${c.app} observation`);
      row.element = { role: element.role, bounds: element.bounds };
      // kCGWindowIsOnscreen: false when the window is on a Space the display is not showing.
      row.windowOnScreen = observation.windows[0]?.onScreen;
      if (
        c.action === "ax_show_menu" &&
        !element.actions.includes("AXShowMenu")
      ) {
        row.skipped = "element does not expose AXShowMenu";
        return row;
      }
      const before = await must("macos_permissions");
      // The CG window id from the observation (NSWindow.windowNumber did not match CGWindowList).
      const windowId = observation.windows[0].windowId;
      const orderBefore = (await target.state()).zOrder;
      row.windowId = windowId;
      const activationsBefore = (await target.state()).activations;
      const actStarted = Date.now();
      const result = await perform(c, observation, element);
      row.dispatch = result.ok ? "dispatched" : result.error?.code;
      if (c.action === "scroll") row.scrollRoute = result.data?.scroll;
      if (!result.ok) row.error = result.error;
      row.pointer = result.data.pointer;
      if (result.data.selection) row.selectionRoute = result.data.selection;
      if (result.data.warning) row.warning = result.data.warning;
      Object.assign(row, await effect(c));
      // Failure inventory (docs/features/chromium-input.md, "Scroll direction"): a wheel inverted
      // by natural scrolling on one Mac and not another, per axis; a wrong-way scroll reported as
      // moved; scrolling moves the real pointer or changes focus. Each direction starts
      // mid-document with a fresh observation, an independent position readback and the sign of
      // every wheel delta the target received.
      if (c.action === "scroll" && row.meaningOk === true) {
        const directions: unknown[] = [];
        row.scrollDirections = directions;
        for (const [direction, axis, sign] of [
          ["up", "y", -1],
          ["right", "x", 1],
          ["left", "x", -1],
        ] as const) {
          await placeScroller(c.app);
          const fresh = await observeApp(c.app);
          const scrollTarget = locate(fresh, label, c.action);
          assert.ok(scrollTarget?.bounds);
          const bounds = scrollTarget.bounds;
          const dispatch = await call("macos_scroll", {
            observationId: fresh.observationId,
            x: bounds.x + bounds.width / 2,
            y: bounds.y + bounds.height / 2,
            direction,
            amount: 300,
          });
          assert.ok(dispatch.ok, JSON.stringify(dispatch.error));
          const moved = await eventually(
            () => scrollerPosition(c.app),
            (position) => (position[axis] - scrollStart[axis]) * sign > 0,
            1500,
          );
          // AppKit smooths one wheel event over about 250 ms; read once the tail has arrived.
          await Bun.sleep(400);
          const settled = await scrollerPosition(c.app);
          const wheel = await wheelTowardEnd(c.app);
          directions.push({
            direction,
            before: scrollStart[axis],
            after: settled[axis],
            scroll: dispatch.data?.scroll,
            wheel: wheel.slice(0, 4),
            wheelEvents: wheel.length,
          });
          assert.ok(
            moved !== undefined &&
              (settled[axis] - scrollStart[axis]) * sign > 0,
            `native ${direction} moves the ${c.app} scroller ${direction}`,
          );
          assert.ok(
            wheel.every((item) => item[axis] * sign >= 0),
            `every ${c.app} wheel delta points ${direction}`,
          );
          assert.notEqual(
            (dispatch.data?.scroll as { direction?: string } | undefined)
              ?.direction,
            "opposite",
            `${direction} is never reported as moved the opposite way`,
          );
        }
      }
      row.latencyMs = Date.now() - actStarted;
      const after = await must("macos_permissions");
      const targetAfter = await target.state();
      row.frontmostBefore = before.frontmostPid;
      row.frontmostAfter = after.frontmostPid;
      row.frontChanged = before.frontmostPid !== after.frontmostPid;
      row.frontTakenByTest =
        row.frontChanged === true &&
        testPids().includes(Number(after.frontmostPid)) &&
        c.placement !== "foreground";
      const userMoved =
        Number(after.secondsSinceUserPointerMove) <
        (Date.now() - actStarted) / 1000;
      row.pointerMoved = userMoved
        ? "user-moved"
        : JSON.stringify(before.hardwarePointer) !==
          JSON.stringify(after.hardwarePointer);
      if (c.app === "appkit")
        row.targetActivated = targetAfter.activations > activationsBefore;
      if (c.placement !== "foreground") {
        // The worker intentionally moves its transparent cursor panel above each target. On
        // macOS 14 it is a layer-0 window, so comparing it as a user window falsely reports a raise.
        // Exclude only the exact panel ID reported by this worker; every other window still counts.
        const cursorWindowId = Number(
          (await must("macos_feedback")).cursorWindowId,
        );
        row.cursorWindowId = cursorWindowId;
        const passed = overtaken(
          orderBefore.filter((id) => id !== cursorWindowId),
          targetAfter.zOrder.filter((id) => id !== cursorWindowId),
          windowId,
        );
        row.zOrderRaised =
          passed === "unknown" ? "unknown" : passed.length > 0 ? passed : false;
      }
      row.pass =
        result.ok &&
        row.received === true &&
        row.meaningOk === true &&
        row.frontChanged === false &&
        row.pointerMoved !== true &&
        row.targetActivated !== true &&
        (row.zOrderRaised === false ||
          row.zOrderRaised === "unknown" ||
          row.zOrderRaised === undefined);
    } catch (error) {
      row.pass = false;
      row.harnessError = error instanceof Error ? error.message : String(error);
    }
    row.elapsedMs = Date.now() - started;
    return row;
  }

  const cases = plan();
  records.push({ plannedCases: cases.length, interference });
  return { runOnce, cases };
}
