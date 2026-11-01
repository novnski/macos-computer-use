import assert from "node:assert/strict";
import { productRuntime } from "../scripts/product-entrypoints.js";
export async function scenario21(suiteContext: {
  fixtureTime: typeof import("./native-actions.js").fixtureTime;
  observe: typeof import("./native-actions.js").observe;
  find: typeof import("./native-actions.js").find;
  label: "Covered refusing press" | "Disabled refusing press";
  refused: typeof import("./native-actions.js").refused;
  eventsSince: typeof import("./native-actions.js").eventsSince;
}) {
  const { fixtureTime, observe, find, label, refused, eventsSince } =
    suiteContext;

  const t = await fixtureTime();
  const o = await observe();
  const button = find(o, label, "AXButton");
  const error = await refused(
    "macos_click",
    { observationId: o.observationId, elementId: button.elementId },
    productRuntime() === "rust"
      ? label === "Disabled refusing press"
        ? "element_disabled"
        : "accessibility_action_outcome_unknown"
      : "accessibility_error",
  );
  if (productRuntime() === "rust") {
    assert.equal(
      error?.details?.outcome,
      label === "Disabled refusing press" ? "refused" : "unknown",
    );
    assert.equal(error?.details?.replay, false);
  }
  await Bun.sleep(300);
  const events = await eventsSince(t, ["cover_click", "refusing_click"]);
  assert.equal(events.length, 0, JSON.stringify(events));
  return error;
}
