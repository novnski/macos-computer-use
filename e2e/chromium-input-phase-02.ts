export type Effect = {
  received: boolean;
  meaningOk: boolean;
  commandSeen?: boolean;
  coercedToLeft?: boolean;
  userActivation?: boolean;
  detail: unknown;
};

import assert from "node:assert/strict";
import { resolve } from "node:path";
import type {
  AppType,
  Case,
  Observation,
  Placement,
} from "./chromium-input.js";
import { createWindowOrderProbe } from "./chromium-input-window-order.js";
import { foregroundTests } from "./focus-guard.js";
export async function phase2(suiteContext: {
  browserCdp: typeof import("./chromium-input.js").browserCdp;
  pageTabs: () => Promise<{ targetId: string; type: string; url: string }[]>;
  pageTargetId: string;
  chromePid: typeof import("./chromium-input.js").chromePid;
  target: typeof import("./chromium-input.js").target;
  must: typeof import("./chromium-input.js").must;
  eventually: typeof import("./chromium-input.js").eventually;
  dir: typeof import("./chromium-input.js").dir;
  call: typeof import("./chromium-input.js").call;
  chromiumSkip: typeof import("./chromium-input.js").chromiumSkip;
  records: typeof import("./chromium-input.js").records;
  interference: typeof import("./chromium-input.js").interference;
  originalFront: typeof import("./chromium-input.js").originalFront;
  cover: typeof import("./chromium-input.js").cover;
  testPids: () => number[];
  evaluate: <T>(expression: string) => Promise<T>;
}) {
  const {
    pageTabs,
    target,
    must,
    eventually,
    dir,
    call,
    chromiumSkip,
    records,
    interference,
    originalFront,
    cover,
    testPids,
    evaluate,
  } = suiteContext;

  const closeExtraTabs = async () => {
    assert.ok(suiteContext.browserCdp);
    for (const tab of await pageTabs())
      if (tab.targetId !== suiteContext.pageTargetId)
        await suiteContext
          .browserCdp!.send("Target.closeTarget", { targetId: tab.targetId })
          .catch(() => {});
  };

  const ids = {
    chromium: String(suiteContext.chromePid),
    appkit: String(target.pid),
  };
  const observeApp = async (app: AppType, ready?: string) => {
    const read = async () =>
      (await must("macos_observe", {
        app: ids[app],
        depth: 30,
        limit: 2000,
      })) as unknown as Observation;
    if (!ready) return read();
    const found = await eventually(
      read,
      (state) =>
        state.elements.some((item) =>
          [item.title, item.description, item.value].includes(ready),
        ),
      20000,
    );
    if (!found)
      await Bun.write(
        resolve(dir, `unready-${app}-observation.json`),
        JSON.stringify(
          await call("macos_observe", {
            app: ids[app],
            depth: 30,
            limit: 2000,
          }),
          null,
          2,
        ),
      );
    assert.ok(found, `${app} accessibility tree exposes ${ready}`);
    return found;
  };
  const chromeWindow = chromiumSkip
    ? { X: 0, Y: 0, Width: 0, Height: 0 }
    : (await observeApp("chromium", "Probe button")).windows[0].bounds;
  records.push({ chromeWindow });
  await observeApp("appkit", "Row 3");

  // Real user input in a controlled app requires a fresh observation before the next action
  // (docs/FAILURE-CONTRACT.md). Activation fails before doing anything in that case, so observing
  // after a quiet period and asking once more is not a replay of an uncertain action.
  async function activate(app: string) {
    assert.ok(
      foregroundTests,
      "activation is gated by MACOS_COMPUTER_USE_E2E_FOREGROUND=1",
    );
    let result = await call("macos_activate_app", { app });
    if (result.error?.code === "user_intervention_requires_observation") {
      interference.push({
        at: new Date().toISOString(),
        app,
        error: result.error,
      });
      await Bun.sleep(900);
      await call("macos_observe", { app });
      result = await call("macos_activate_app", { app });
    }
    assert.ok(result.ok, `macos_activate_app: ${JSON.stringify(result.error)}`);
  }
  let covered = false;
  let previousPlacement: Placement | undefined;
  async function establish(c: Case) {
    // A foreground case intentionally activated a fixture. Restore the original app before
    // the next background case, while still failing unexpected activations during an action.
    if (
      previousPlacement === "foreground" &&
      c.placement !== "foreground" &&
      originalFront.bundleId
    ) {
      await activate(originalFront.bundleId);
      assert.ok(
        await eventually(
          async () => Number((await must("macos_permissions")).frontmostPid),
          (pid) => pid === originalFront.pid,
        ),
        "original foreground restored between placements",
      );
    }
    const coverWanted = c.placement === "occluded";
    if (!coverWanted && covered) {
      await cover.command("hide");
      assert.ok(
        await eventually(
          () => cover.state(),
          (state) => !state.visible,
        ),
        "cover hidden between placements",
      );
    }
    covered = coverWanted;
    const frontmost = Number((await must("macos_permissions")).frontmostPid);
    if (c.placement === "foreground") {
      if (frontmost !== Number(ids[c.app])) {
        await activate(ids[c.app]);
        assert.ok(
          await eventually(
            async () => Number((await must("macos_permissions")).frontmostPid),
            (pid) => pid === Number(ids[c.app]),
          ),
          "foreground placement",
        );
        await Bun.sleep(300);
      }
    } else
      assert.ok(
        !testPids().includes(frontmost),
        `background placement, but test process ${frontmost} is frontmost`,
      );
    previousPlacement = c.placement;
    if (c.app === "chromium" && c.placement !== "foreground")
      return {
        visibility: await evaluate<string>("document.visibilityState"),
      };
    return {};
  }
  // Wheel-direction cases start mid-document, so a wheel sent the wrong way can move and is
  // caught. From the top, a wrong-way "down" cannot move, and AppKit's scroll-bar fallback hid
  // the inverted wheel (4acd59c; docs/features/chromium-input.md, "Scroll direction").
  const scrollStart = { x: 400, y: 600 };
  /** The scroller's position in document top-left coordinates. */
  const scrollerPosition = async (app: AppType) =>
    app === "chromium"
      ? evaluate<{ x: number; y: number }>(
          "({ x: scroller.scrollLeft, y: scroller.scrollTop })",
        )
      : (await target.state()).scroll;
  /** Wheel deltas the target received, positive toward the end (down/right). */
  const wheelTowardEnd = async (app: AppType) =>
    app === "chromium"
      ? (
          await evaluate<{ type: string; deltaX: number; deltaY: number }[]>(
            "window.__state().log",
          )
        )
          .filter((item) => item.type === "wheel")
          .map((item) => ({ x: item.deltaX, y: item.deltaY }))
      : // AppKit delivers negative scrollingDelta toward the end.
        (await target.state()).wheel.map((item) => ({
          x: -item.deltaX,
          y: -item.deltaY,
        }));
  async function placeScroller(app: AppType) {
    if (app === "chromium")
      await evaluate(
        `(window.__reset(), scroller.scrollLeft = ${scrollStart.x}, scroller.scrollTop = ${scrollStart.y}, true)`,
      );
    else await target.command(`scroll ${scrollStart.x} ${scrollStart.y}`);
    assert.ok(
      await eventually(
        () => scrollerPosition(app),
        (position) =>
          Math.abs(position.x - scrollStart.x) < 1 &&
          Math.abs(position.y - scrollStart.y) < 1,
        3000,
      ),
      "scroller placed mid-document",
    );
  }
  async function reset(c: Case) {
    if (c.app === "chromium") {
      await closeExtraTabs();
      await evaluate("window.__reset()");
      if (c.foregroundLease) {
        // The fixture owns setup. The tested Command-click is still a real native lease.
        assert.equal(
          await evaluate(
            "(document.getElementById('text').focus(), document.activeElement.id)",
          ),
          "text",
        );
      }
    } else {
      await target.command(
        `reset\nselect ${c.action === "list_select" ? "0" : "none"}`,
      );
      await eventually(
        () => target.state(),
        (state) =>
          state.presses.length === 0 &&
          state.links.length === 0 &&
          state.mouse.length === 0 &&
          JSON.stringify(state.selection) ===
            (c.action === "list_select" ? "[0]" : "[]"),
        3000,
      );
    }
    if (c.action === "scroll") await placeScroller(c.app);
  }

  return {
    windowOrder: createWindowOrderProbe(cover, must, suiteContext.chromePid),
    ids,
    observeApp,
    activate,
    establish,
    scrollStart,
    scrollerPosition,
    wheelTowardEnd,
    placeScroller,
    reset,
  };
}
