import assert from "node:assert/strict";
import { productRuntime } from "../scripts/product-entrypoints.js";
export async function scenario7(suiteContext: {
  fixtureCommand: typeof import("./native-actions.js").fixtureCommand;
  observe: typeof import("./native-actions.js").observe;
  ok: typeof import("./native-actions.js").ok;
  until: typeof import("./native-actions.js").until;
  state: typeof import("./native-actions.js").state;
}) {
  const { fixtureCommand, observe, ok, until, state } = suiteContext;

  await fixtureCommand("clear");
  await fixtureCommand("focus field");
  const o = await observe();
  const data = await ok("macos_type_text", {
    observationId: o.observationId,
    text: "fresh",
    mode: "replace",
  });
  if (productRuntime() === "rust") {
    const typing = data.typing as Record<string, unknown>;
    const replaced = typing.replaced as Record<string, unknown>;
    assert.equal(replaced.previousLength, 0);
  }
  assert.equal((data.replaced as Record<string, unknown>).previousText, "");
  await until(state, (s) => s.field === "fresh", "typed");
  return data;
}
