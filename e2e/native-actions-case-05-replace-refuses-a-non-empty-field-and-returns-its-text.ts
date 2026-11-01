import assert from "node:assert/strict";
import { productRuntime } from "../scripts/product-entrypoints.js";
export async function scenario5(suiteContext: {
  fixtureCommand: typeof import("./native-actions.js").fixtureCommand;
  observe: typeof import("./native-actions.js").observe;
  refused: typeof import("./native-actions.js").refused;
  state: typeof import("./native-actions.js").state;
}) {
  const { fixtureCommand, observe, refused, state } = suiteContext;

  await fixtureCommand("clear");
  await fixtureCommand("focus prefilled");
  const o = await observe();
  const error = await refused(
    "macos_type_text",
    { observationId: o.observationId, text: "New", mode: "replace" },
    "would_replace_content",
  );
  assert.equal(error?.details?.previousText, "Keep this text");
  if (productRuntime() === "rust") {
    assert.equal(error?.details?.outcome, "refused");
    assert.equal(error?.details?.replay, false);
  }
  await Bun.sleep(300);
  assert.equal((await state()).prefilled, "Keep this text");
  return error?.details;
}
