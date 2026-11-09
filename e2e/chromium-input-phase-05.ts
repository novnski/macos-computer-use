import assert from "node:assert/strict";
import type { AppType, Case, Element, Observation } from "./chromium-input.js";
import type { createWindowOrderProbe } from "./chromium-input-window-order.js";

type WindowOrderProbe = ReturnType<typeof createWindowOrderProbe>;
type OrderSample = Awaited<ReturnType<WindowOrderProbe>>;
export async function phase5(suiteContext: {
  key: typeof import("./chromium-input.js").key;
  windowOrder: WindowOrderProbe;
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
  ) => ReturnType<typeof import("./chromium-input.js").call>;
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
    windowOrder,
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
      let observation = await observeApp(c.app);
      if (c.foregroundLease) {
        const focusedEditor = (value: Observation) => {
          const editor = locate(value, labels.input_focus, "input_focus");
          return editor?.role === "AXTextField" && editor.focused === true;
        };
        if (!focusedEditor(observation)) {
          await eventually(
            async () => {
              observation = await observeApp(c.app);
              return observation;
            },
            focusedEditor,
            3000,
          );
        }
        row.foregroundFocusRows = observation.elements
          .filter((item) => item.focused === true)
          .map((item) => ({
            role: item.role,
            hasBounds: item.bounds !== undefined,
            hasTitle: Boolean(item.title),
            hasDescription: Boolean(item.description),
            hasIdentifier: Boolean(item.identifier),
          }));
        assert.ok(
          focusedEditor(observation),
          "fixture editor has exact observed AX focus before held Command",
        );
      }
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
      const observedWindow = observation.windows[0];
      row.windowId = observedWindow.windowId;
      const orderEvidence: unknown[] = [];
      const occluded = c.placement === "occluded";
      if (c.placement !== "foreground") row.windowOrderEvidence = orderEvidence;
      const sampleBefore = async (
        phase: string,
        window: typeof observedWindow,
      ) => {
        const sample = await windowOrder(
          phase,
          window,
          orderEvidence,
          occluded ? "place" : undefined,
        );
        if (occluded) {
          assert.ok(
            sample.qualification?.qualified,
            "actual cover is above and contains the observed Chrome window before input",
          );
          const front = Number((await must("macos_permissions")).frontmostPid);
          assert.ok(
            front > 0 && !testPids().includes(front),
            "cover setup preserves a background target",
          );
        }
        return sample;
      };
      const sampleAfter = async (
        phase: string,
        window: typeof observedWindow,
        baseline: OrderSample,
      ) => {
        const sample = await windowOrder(
          phase,
          window,
          orderEvidence,
          occluded ? "verify" : undefined,
        );
        const passed = overtaken(baseline.order, sample.order, window.windowId);
        return {
          cursorWindowId: sample.cursorWindowId,
          zOrderRaised:
            passed === "unknown"
              ? "unknown"
              : passed.length > 0
                ? passed
                : false,
          coverPreserved:
            !occluded ||
            (sample.qualification?.qualified === true &&
              sample.qualification.coverWindowId ===
                baseline.qualification?.coverWindowId),
        };
      };
      const orderBefore =
        c.placement === "foreground"
          ? undefined
          : await sampleBefore("before", observedWindow);
      const before = await must("macos_permissions");
      const activationsBefore = (await target.state()).activations;
      const actStarted = Date.now();
      row.inputAttempted = true;
      const result = await perform(c, observation, element);
      row.dispatch = result.ok ? "dispatched" : result.error?.code;
      row.refusedBeforeInput =
        !result.ok &&
        result.error?.details?.outcome === "refused" &&
        result.error.details.replay === false;
      if (c.action === "scroll") row.scrollRoute = result.data?.scroll;
      if (!result.ok) row.error = result.error;
      row.pointer = result.data.pointer;
      if (result.data.selection) row.selectionRoute = result.data.selection;
      if (result.data.warning) row.warning = result.data.warning;
      Object.assign(row, await effect(c));
      if (occluded && orderBefore) {
        Object.assign(
          row,
          await sampleAfter("after", observedWindow, orderBefore),
        );
      }
      // Failure inventory (docs/features/chromium-input.md, "Scroll direction"): a wheel inverted
      // by natural scrolling on one Mac and not another, per axis; a wrong-way scroll reported as
      // moved; scrolling moves the real pointer or changes focus. Each direction starts
      // mid-document with a fresh observation, an independent position readback and the sign of
      // every wheel delta the target received.
      if (
        c.action === "scroll" &&
        result.ok &&
        row.meaningOk === true &&
        (!occluded ||
          (row.coverPreserved === true && row.zOrderRaised === false))
      ) {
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
          const directionWindow = fresh.windows[0];
          const directionBefore = occluded
            ? await sampleBefore(`${direction} before`, directionWindow)
            : undefined;
          const dispatch = await call("macos_scroll", {
            observationId: fresh.observationId,
            x: bounds.x + bounds.width / 2,
            y: bounds.y + bounds.height / 2,
            direction,
            amount: 300,
          });
          if (!dispatch.ok && directionBefore) {
            await sampleAfter(
              `${direction} after failed dispatch`,
              directionWindow,
              directionBefore,
            );
          }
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
          const directionOrder = directionBefore
            ? await sampleAfter(
                `${direction} after`,
                directionWindow,
                directionBefore,
              )
            : undefined;
          directions.push({
            direction,
            before: scrollStart[axis],
            after: settled[axis],
            scroll: dispatch.data?.scroll,
            wheel: wheel.slice(0, 4),
            wheelEvents: wheel.length,
            windowOrder: directionOrder,
          });
          if (
            directionOrder &&
            (!directionOrder.coverPreserved ||
              directionOrder.zOrderRaised !== false)
          ) {
            Object.assign(row, directionOrder);
            break;
          }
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
      if (!occluded && orderBefore) {
        Object.assign(
          row,
          await sampleAfter("after", observedWindow, orderBefore),
        );
      }
      const commandBackground =
        c.app === "chromium" &&
        c.placement !== "foreground" &&
        c.modifier === "command";
      const backgroundPreserved =
        row.frontChanged === false &&
        (commandBackground
          ? row.pointerMoved === false
          : row.pointerMoved !== true) &&
        row.targetActivated !== true &&
        (!occluded || row.coverPreserved === true) &&
        (commandBackground || occluded
          ? row.zOrderRaised === false
          : row.zOrderRaised === false ||
            row.zOrderRaised === "unknown" ||
            row.zOrderRaised === undefined);
      if (c.expectedRefusal) {
        const detail = row.detail as {
          log?: string[];
          tabs?: number;
          hash?: string;
          selection?: string[];
          active?: string;
        };
        row.refusalVerified =
          !result.ok &&
          result.error?.code === c.expectedRefusal &&
          result.error.details?.outcome === "refused" &&
          result.error.details?.replay === false &&
          result.error.details?.requiredForeground === "lease" &&
          row.received === false &&
          detail.log?.length === 0 &&
          detail.tabs === 1 &&
          detail.hash === "" &&
          detail.active === "" &&
          JSON.stringify(detail.selection) === '["o1"]';
        row.pass = row.refusalVerified === true && backgroundPreserved;
      } else {
        row.pass =
          result.ok &&
          row.received === true &&
          row.meaningOk === true &&
          backgroundPreserved;
      }
      if (c.expectedRefusal && c.action === "link_click" && row.pass === true) {
        const safeCase: Case = {
          ...c,
          route: "auto",
          modifier: "none",
          target: undefined,
          expectedRefusal: undefined,
        };
        // Reuse this exact observation. No observe/reset/coordinate refresh occurs
        // between the refused Command request and the supported unmodified click.
        assert.ok(orderBefore, "background order baseline for authority reuse");
        row.refusedBeforeInput = false;
        const safe = await perform(safeCase, observation, element);
        const safeEffect = await effect(safeCase);
        const verifiedOnce =
          safe.ok && safeEffect.received && safeEffect.meaningOk;
        const reuse: Record<string, unknown> = {
          observationId: observation.observationId,
          safeRoute: safeCase.route,
          safeModifier: safeCase.modifier,
          safeError: safe.error,
          verifiedOnce,
          safeEffect,
        };
        row.authorityReuse = reuse;
        // A stale-authority probe is permitted only after the preceding edit has
        // independently verified its exact effect. An uncertain outcome stops here.
        if (verifiedOnce) {
          const spent = await perform(safeCase, observation, element);
          const afterSpent = await effect(safeCase);
          const safeDetail = safeEffect.detail as {
            log: string[];
            tabs: number;
            tabUrls: string[];
          };
          const spentDetail = afterSpent.detail as typeof safeDetail;
          reuse.spentError = spent.error;
          reuse.spentRefused =
            !spent.ok && spent.error?.code === "stale_observation";
          reuse.effectUnchanged =
            JSON.stringify(spentDetail.log) ===
              JSON.stringify(safeDetail.log) &&
            spentDetail.tabs === safeDetail.tabs &&
            JSON.stringify([...spentDetail.tabUrls].sort()) ===
              JSON.stringify([...safeDetail.tabUrls].sort());
        }
        const reuseAfter = await must("macos_permissions");
        const reuseOrder = await sampleAfter(
          "after authority reuse",
          observedWindow,
          orderBefore,
        );
        row.frontmostAfter = reuseAfter.frontmostPid;
        row.frontChanged = before.frontmostPid !== reuseAfter.frontmostPid;
        row.frontTakenByTest =
          row.frontChanged === true &&
          testPids().includes(Number(reuseAfter.frontmostPid));
        row.pointerMoved =
          JSON.stringify(before.hardwarePointer) !==
          JSON.stringify(reuseAfter.hardwarePointer);
        Object.assign(row, reuseOrder);
        row.pass =
          verifiedOnce &&
          reuse.spentRefused === true &&
          reuse.effectUnchanged === true &&
          row.frontChanged === false &&
          row.pointerMoved === false &&
          row.zOrderRaised === false;
      }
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
