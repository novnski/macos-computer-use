import assert from "node:assert/strict";
import { productRuntime } from "../scripts/product-entrypoints.js";
export async function scenario14(suiteContext: {
  fixtureCommand: typeof import("./native-actions.js").fixtureCommand;
  observe: typeof import("./native-actions.js").observe;
  ok: typeof import("./native-actions.js").ok;
  until: typeof import("./native-actions.js").until;
  state: typeof import("./native-actions.js").state;
}) {
  const { fixtureCommand, observe, ok, until, state } = suiteContext;

  await fixtureCommand("clear");
  await fixtureCommand("fill follow 600");
  await fixtureCommand("focus follow");
  const previous = (await state()).follow;
  assert.equal(previous.length, 600, "fixture begins with 600 UTF-16 units");
  const o = await observe();
  const data = await ok("macos_type_text", {
    observationId: o.observationId,
    text: "short",
    mode: "replace",
    overwrite: true,
  });
  const typing = data.typing as Record<string, unknown> | undefined;
  const replaced = data.replaced as Record<string, unknown>;
  assert.equal(replaced.previousLength, previous.length);
  if (productRuntime() === "rust") {
    assert.equal(
      (typing?.replaced as Record<string, unknown>)?.previousLength,
      previous.length,
    );
  }
  assert.equal(String(replaced.previousText).length, 500);
  assert.equal(replaced.previousTruncated, true);
  await until(state, (s) => s.follow === "short", "replaced");
  return {
    previousLength: replaced.previousLength,
    truncated: replaced.previousTruncated,
    previousTextExposed: replaced.previousText !== undefined,
  };
}
