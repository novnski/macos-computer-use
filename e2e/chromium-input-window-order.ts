import assert from "node:assert/strict";
import {
  eventually,
  type FixtureState,
  type Observation,
} from "./chromium-input-support.js";

type ObservedWindow = Observation["windows"][number];

export function createWindowOrderProbe(
  cover: typeof import("./chromium-input.js").cover,
  must: typeof import("./chromium-input.js").must,
  chromePid: number,
) {
  let sequence = 0;
  async function cursorId() {
    const id = (await must("macos_feedback")).cursorWindowId;
    assert.ok(
      id === null ||
        (typeof id === "number" && Number.isSafeInteger(id) && id > 0),
      "own-session cursor identity is readable",
    );
    return id;
  }

  function qualifyCover(state: FixtureState, expected: ObservedWindow) {
    const bounds = expected.bounds;
    const windows = state.windowOrderProbe?.windows ?? [];
    const rawOrder = state.zOrder;
    const target = windows.find(
      (window) => window.id === expected.windowId && window.pid === chromePid,
    );
    const coverWindows = windows.filter((window) => window.pid === cover.pid);
    const coverWindow = coverWindows.length === 1 ? coverWindows[0] : undefined;
    const targetBounds = target?.bounds;
    const coverBounds = coverWindow?.bounds;
    const targetIndex = rawOrder.indexOf(expected.windowId);
    const coverIndex = coverWindow ? rawOrder.indexOf(coverWindow.id) : -1;
    return {
      coverWindowId: coverWindow?.id ?? null,
      qualified: Boolean(
        state.visible &&
          targetBounds &&
          coverBounds &&
          targetIndex >= 0 &&
          coverIndex >= 0 &&
          coverIndex < targetIndex &&
          targetBounds.X === bounds.X &&
          targetBounds.Y === bounds.Y &&
          targetBounds.Width === bounds.Width &&
          targetBounds.Height === bounds.Height &&
          coverBounds.X <= targetBounds.X &&
          coverBounds.Y <= targetBounds.Y &&
          coverBounds.X + coverBounds.Width >=
            targetBounds.X + targetBounds.Width &&
          coverBounds.Y + coverBounds.Height >=
            targetBounds.Y + targetBounds.Height,
      ),
    };
  }

  return async function sampleOrder(
    phase: string,
    expected: ObservedWindow,
    evidence: unknown[],
    coverMode?: "place" | "verify",
  ) {
    for (let attempt = 0; attempt < 3; attempt++) {
      const cursorBefore = await cursorId();
      const token = String(++sequence);
      const bounds = expected.bounds;
      const placement =
        coverMode === "place" && attempt === 0
          ? `cover ${bounds.X} ${bounds.Y} ${bounds.Width} ${bounds.Height}\n`
          : "";
      await cover.command(
        `${placement}order-probe ${token} ${expected.windowId}`,
      );
      let lastMatching: FixtureState | undefined;
      const settled = await eventually(
        async () => {
          const value = await cover.state();
          if (value.windowOrderProbe?.token === token) lastMatching = value;
          return value;
        },
        (value) =>
          value.windowOrderProbe?.token === token &&
          (coverMode !== "place" || qualifyCover(value, expected).qualified),
        2000,
      );
      const state = settled ?? lastMatching;
      assert.ok(state?.windowOrderProbe, "fresh fixture window-order sample");
      const cursorAfter = await cursorId();
      const { windows } = state.windowOrderProbe;
      const rawOrder = state.zOrder;
      const qualification = coverMode
        ? qualifyCover(state, expected)
        : undefined;
      const order =
        cursorBefore === cursorAfter
          ? rawOrder.filter((id) => id !== cursorBefore)
          : undefined;
      evidence.push({
        phase,
        token,
        cursorBefore,
        cursorAfter,
        rawOrder,
        order,
        windows,
        expected,
        qualification,
      });
      if (order) return { order, cursorWindowId: cursorBefore, qualification };
    }
    throw new Error(
      "own-session cursor identity changed across each order sample",
    );
  };
}
