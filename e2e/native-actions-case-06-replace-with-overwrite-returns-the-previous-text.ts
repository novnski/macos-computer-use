import assert from "node:assert/strict";
import { productRuntime } from "../scripts/product-entrypoints.js";
export async function scenario6(suiteContext: {
  fixtureCommand: typeof import("./native-actions.js").fixtureCommand;
  observe: typeof import("./native-actions.js").observe;
  ok: typeof import("./native-actions.js").ok;
  until: typeof import("./native-actions.js").until;
  state: typeof import("./native-actions.js").state;
}) {
  const { fixtureCommand, observe, ok, until, state } = suiteContext;

  await fixtureCommand("focus prefilled");
  const previous = (await state()).prefilled;
  assert.equal(previous, "Keep this text");
  const o = await observe();
  const data = await ok("macos_type_text", {
    observationId: o.observationId,
    text: "New",
    mode: "replace",
    overwrite: true,
  });
  if (productRuntime() === "rust") {
    const typing = data.typing as Record<string, unknown>;
    assert.equal(
      (typing.replaced as Record<string, unknown>).previousLength,
      previous.length,
    );
  }
  const replaced = data.replaced as Record<string, unknown>;
  assert.equal(replaced.previousText, previous);
  assert.equal(replaced.previousTruncated, false);
  await until(state, (s) => s.prefilled === "New", "replaced");
  return data;
}
