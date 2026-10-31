import assert from "node:assert/strict";
import type { ScrollReport } from "./ax-actions.js";
export async function scenario3(suiteContext: {
  resetScroll: typeof import("./ax-actions.js").resetScroll;
  item: {
    which: "rows" | "plain";
    direction: string;
    strategy: string;
    start: [number, number];
  };
  state: typeof import("./ax-actions.js").state;
  observe: typeof import("./ax-actions.js").observe;
  area: typeof import("./ax-actions.js").area;
  call: typeof import("./ax-actions.js").call;
  scrollTable: typeof import("./ax-actions.js").scrollTable;
}) {
  const { resetScroll, item, state, observe, area, call, scrollTable } =
    suiteContext;

  await resetScroll(item.which, ...item.start);
  const before = (await state())[item.which === "rows" ? "scroll" : "plain"];
  const o = await observe();
  const target = area(
    o,
    item.which === "rows" ? "Rows scroll area" : "Plain scroll area",
  );
  const reply = await call("macos_scroll_to", {
    observationId: o.observationId,
    elementId: target.elementId,
    mode: "page",
    direction: item.direction,
    strategy: item.strategy,
  });
  // A page that moved the wrong way is refused after the fact, with the position changed.
  const inverted = reply.error?.code === "page_direction_inverted";
  assert.ok(reply.ok || inverted, JSON.stringify(reply.error));
  const scroll = (reply.data?.scroll ?? {
    strategy: item.strategy,
    moved: true,
    directionMatched: false,
    axErrors: reply.error?.message,
  }) as ScrollReport;
  await Bun.sleep(400);
  const after = (await state())[item.which === "rows" ? "scroll" : "plain"];
  const horizontal = item.direction === "left" || item.direction === "right";
  const delta = horizontal ? after.x - before.x : after.y - before.y;
  // "Toward the end" is down/right; a non-flipped document's y origin is at the bottom.
  const towardEnd = item.direction === "down" || item.direction === "right";
  const visualDelta = !horizontal && !after.flipped ? -delta : delta;
  const actualDirectionMatched = delta === 0 || visualDelta > 0 === towardEnd;
  const row = {
    kind: "page",
    area: item.which,
    flipped: after.flipped,
    direction: item.direction,
    requestedStrategy: item.strategy,
    strategy: scroll.strategy,
    axErrors: scroll.axErrors,
    fixtureDeltaPoints: delta,
    visiblePoints: horizontal ? after.visibleWidth : after.visibleHeight,
    moved: delta !== 0,
    actualDirectionMatched,
    reportedDirectionMatched: scroll.directionMatched,
    reportedDeltaPoints: scroll.deltaPoints,
  };
  scrollTable.push(row);
  // The report must agree with what the fixture saw, whatever the route did.
  assert.equal(scroll.moved, delta !== 0, JSON.stringify(row));
  assert.equal(
    scroll.directionMatched,
    actualDirectionMatched,
    JSON.stringify(row),
  );
  if (scroll.strategy === "scroll_bar") {
    assert.ok(actualDirectionMatched && delta !== 0, JSON.stringify(row));
    assert.ok(
      Math.abs(Math.abs(delta) - (row.visiblePoints - 10)) <= 4,
      `one page minus 10 pt: ${JSON.stringify(row)}`,
    );
  }
  return row;
}
