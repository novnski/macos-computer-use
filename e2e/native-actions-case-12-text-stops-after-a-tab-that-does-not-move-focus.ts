import assert from "node:assert/strict";
import { productRuntime } from "../scripts/product-entrypoints.js";
export async function scenario12(suiteContext: {
  fixtureCommand: typeof import("./native-actions.js").fixtureCommand;
  observe: typeof import("./native-actions.js").observe;
  refused: typeof import("./native-actions.js").refused;
  state: typeof import("./native-actions.js").state;
}) {
  const { fixtureCommand, observe, refused, state } = suiteContext;

  await fixtureCommand("clear");
  await fixtureCommand("tab-to none");
  await fixtureCommand("focus field");
  const o = await observe();
  const error = await refused(
    "macos_type_text",
    { observationId: o.observationId, text: "ab\tcd" },
    "focus_not_moved",
  );
  if (productRuntime() === "rust") {
    assert.equal(error?.details?.outcome, "unknown");
    assert.equal(error?.details?.replay, false);
    assert.equal(error?.details?.dispatched, true);
  }
  await Bun.sleep(300);
  const s = await state();
  assert.ok(
    !s.field.includes("cd") && !s.prefilled.includes("cd"),
    JSON.stringify(s.field),
  );
  return { error, field: s.field };
}
