export async function scenario4(suiteContext: {
  resetScroll: typeof import("./ax-actions.js").resetScroll;
  observe: typeof import("./ax-actions.js").observe;
  area: typeof import("./ax-actions.js").area;
  ok: typeof import("./ax-actions.js").ok;
  until: typeof import("./ax-actions.js").until;
  state: typeof import("./ax-actions.js").state;
  scrollTable: typeof import("./ax-actions.js").scrollTable;
}) {
  const { resetScroll, observe, area, ok, until, state, scrollTable } =
    suiteContext;

  await resetScroll("rows");
  const o = await observe();
  const target = area(o, "Rows scroll area");
  await ok("macos_scroll", {
    observationId: o.observationId,
    elementId: target.elementId,
    direction: "down",
    amount: 300,
  });
  const settled = await until(
    state,
    (s) => s.scroll.y > 0,
    "wheel moved",
    3000,
  ).catch(() => undefined);
  await Bun.sleep(800);
  const y = (await state()).scroll.y;
  const row = {
    kind: "wheel",
    requestedPoints: 300,
    fixtureDeltaPoints: y,
    moved: settled !== undefined,
  };
  scrollTable.push(row);
  return row;
}
