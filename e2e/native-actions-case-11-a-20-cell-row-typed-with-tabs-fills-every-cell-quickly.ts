import assert from "node:assert/strict";
export async function scenario11(suiteContext: {
  fixtureCommand: typeof import("./native-actions.js").fixtureCommand;
  until: typeof import("./native-actions.js").until;
  state: typeof import("./native-actions.js").state;
  observe: typeof import("./native-actions.js").observe;
  find: typeof import("./native-actions.js").find;
  ok: typeof import("./native-actions.js").ok;
}) {
  const { fixtureCommand, until, state, observe, find, ok } = suiteContext;

  await fixtureCommand("row");
  await until(
    () => state(),
    (value) => (value.row ?? []).length === 20,
    "row",
  );
  try {
    const o = await observe();
    const first = find(o, "Row cell 1", "AXTextField");
    const text = Array.from({ length: 20 }, (_, index) => `c${index + 1}`).join(
      "\t",
    );
    const started = Date.now();
    await ok("macos_type_text", {
      observationId: o.observationId,
      elementId: first.elementId,
      text,
    });
    const ms = Date.now() - started;
    const s = await until(
      () => state(),
      (value) => (value.row ?? [])[19] === "c20",
      "every cell",
    );
    assert.deepEqual(
      s.row,
      Array.from({ length: 20 }, (_, index) => `c${index + 1}`),
    );
    assert.ok(ms < 6000, `row took ${ms} ms`);
    return { ms, perCellMs: Math.round(ms / 20) };
  } finally {
    await fixtureCommand("closerow");
  }
}
