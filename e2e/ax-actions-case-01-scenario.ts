import assert from "node:assert/strict";
import type { ScrollReport } from "./ax-actions.js";
export async function scenario1(suiteContext: {
  observe: typeof import("./ax-actions.js").observe;
  area: typeof import("./ax-actions.js").area;
  which: "rows" | "plain";
  ok: typeof import("./ax-actions.js").ok;
  vertical: number | undefined;
  horizontal: number | undefined;
  state: typeof import("./ax-actions.js").state;
  scrollTable: typeof import("./ax-actions.js").scrollTable;
}) {
  const { observe, area, which, ok, vertical, horizontal, state, scrollTable } =
    suiteContext;

  const o = await observe();
  const target = area(
    o,
    which === "rows" ? "Rows scroll area" : "Plain scroll area",
  );
  const data = await ok("macos_scroll_to", {
    observationId: o.observationId,
    elementId: target.elementId,
    mode: "position",
    vertical,
    horizontal,
  });
  const scroll = data.scroll as ScrollReport;
  await Bun.sleep(150);
  const truth = (await state())[which === "rows" ? "scroll" : "plain"];
  const rangeY = truth.documentHeight - truth.visibleHeight;
  const rangeX = truth.documentWidth - truth.visibleWidth;
  // AppKit's value 0 is the top edge; a non-flipped document's origin is at the bottom.
  const expectedY =
    vertical === undefined
      ? undefined
      : truth.flipped
        ? vertical * rangeY
        : (1 - vertical) * rangeY;
  const expectedX = horizontal === undefined ? undefined : horizontal * rangeX;
  const row = {
    area: which,
    flipped: truth.flipped,
    requested: { vertical, horizontal },
    achievedValue: scroll.achieved,
    fixtureOffset: { x: truth.x, y: truth.y },
    expectedOffset: { x: expectedX, y: expectedY },
    errorPoints: {
      x: expectedX === undefined ? 0 : Math.abs(truth.x - expectedX),
      y: expectedY === undefined ? 0 : Math.abs(truth.y - expectedY),
    },
    reportedVisibleRect: scroll.after?.visibleRect,
    withinTolerance: scroll.withinTolerance,
  };
  scrollTable.push({ kind: "position", ...row });
  assert.equal(scroll.withinTolerance, true, JSON.stringify(scroll));
  assert.ok(
    row.errorPoints.x <= 1 && row.errorPoints.y <= 1,
    JSON.stringify(row),
  );
  if (truth.flipped && expectedY !== undefined)
    assert.ok(
      Math.abs(scroll.after.vertical.offset - truth.y) <= 3,
      `reported offset ${scroll.after.vertical.offset} vs ${truth.y}`,
    );
  return row;
}
