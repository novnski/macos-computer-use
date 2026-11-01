import assert from "node:assert/strict";
import { productRuntime } from "../scripts/product-entrypoints.js";
export async function scenario20(suiteContext: {
  fixtureTime: typeof import("./native-actions.js").fixtureTime;
  observe: typeof import("./native-actions.js").observe;
  find: typeof import("./native-actions.js").find;
  ok: typeof import("./native-actions.js").ok;
  refused: typeof import("./native-actions.js").refused;
  until: typeof import("./native-actions.js").until;
  eventsSince: typeof import("./native-actions.js").eventsSince;
}) {
  const { fixtureTime, observe, find, ok, refused, until, eventsSince } =
    suiteContext;

  const t = await fixtureTime();
  const o = await observe();
  const button = find(o, "Refusing press", "AXButton");
  if (productRuntime() === "rust") {
    const error = await refused(
      "macos_click",
      { observationId: o.observationId, elementId: button.elementId },
      "accessibility_action_outcome_unknown",
    );
    assert.equal(error?.details?.outcome, "unknown");
    assert.equal(error?.details?.replay, false);
    assert.equal(
      error?.details?.lateAction,
      undefined,
      "non-timeout AX failures are not late successes",
    );
    await Bun.sleep(300);
    const clicks = await eventsSince(t, ["refusing_click"]);
    assert.equal(
      clicks.length,
      0,
      "unknown AXPress is never replayed as a click",
    );
    return { error, clicks: clicks.length };
  }
  const data = await ok("macos_click", {
    observationId: o.observationId,
    elementId: button.elementId,
  });
  assert.equal(
    (data.pressFallback as { axError?: number } | undefined)?.axError,
    -25200,
    JSON.stringify(data).slice(0, 400),
  );
  const clicks = await until(
    () => eventsSince(t, ["refusing_click"]),
    (events) => events.length > 0,
    "pointer click on the refusing button",
  );
  return { fallback: data.pressFallback, clicks: clicks.length };
}
