import assert from "node:assert/strict";
import type { ScrollReport } from "./ax-actions.js";
export async function scenario2(suiteContext: {
  resetScroll: typeof import("./ax-actions.js").resetScroll;
  item: {
    name: string;
    which: "rows" | "plain";
    text: string;
    strategy?: string;
    expect?: string;
    error?: string;
    start?: number;
  };
  state: typeof import("./ax-actions.js").state;
  observe: typeof import("./ax-actions.js").observe;
  label: typeof import("./ax-actions.js").label;
  refused: typeof import("./ax-actions.js").refused;
  scrollTable: typeof import("./ax-actions.js").scrollTable;
  ok: typeof import("./ax-actions.js").ok;
  area: typeof import("./ax-actions.js").area;
  inside: typeof import("./ax-actions.js").inside;
  invocationsSince: typeof import("./ax-actions.js").invocationsSince;
}) {
  const {
    resetScroll,
    item,
    state,
    observe,
    label,
    refused,
    scrollTable,
    ok,
    area,
    inside,
    invocationsSince,
  } = suiteContext;

  await resetScroll(item.which, 0, item.start ?? 0);
  const before = (await state()).invocations.length;
  const o = await observe();
  const target = label(o, item.text);
  const args = {
    observationId: o.observationId,
    elementId: target.elementId,
    mode: "reveal",
    strategy: item.strategy ?? "auto",
  };
  if (item.error) {
    const error = await refused("macos_scroll_to", args, item.error);
    scrollTable.push({
      kind: "reveal",
      case: item.name,
      target: item.text,
      error: error?.code,
    });
    return error;
  }
  const data = await ok("macos_scroll_to", args);
  const scroll = data.scroll as ScrollReport;
  assert.equal(scroll.strategy, item.expect, JSON.stringify(scroll));
  assert.equal(scroll.revealed, true);
  await Bun.sleep(150);
  const after = await observe();
  const shown = label(after, item.text);
  const container = area(
    after,
    item.which === "rows" ? "Rows scroll area" : "Plain scroll area",
  );
  assert.ok(
    shown.bounds && container.bounds && inside(shown.bounds, container.bounds),
    "element inside the scroll area",
  );
  const truth = (await state())[item.which === "rows" ? "scroll" : "plain"];
  if (item.expect === "scroll_to_visible")
    assert.ok(
      (await invocationsSince(before)).some(
        (entry) => entry.name === `scrollToVisible:${item.text}`,
      ),
      "the element's own AXScrollToVisible ran",
    );
  const row = {
    kind: "reveal",
    case: item.name,
    target: item.text,
    strategy: scroll.strategy,
    attempts: scroll.attempts,
    startOffset: item.start ?? 0,
    fixtureOffset: { x: truth.x, y: truth.y },
    elementFrame: shown.bounds,
    scrollAreaFrame: container.bounds,
  };
  scrollTable.push(row);
  return row;
}
