import assert from "node:assert/strict";
import type { FixtureState } from "./native-actions.js";
export async function scenario28(suiteContext: {
  observe: typeof import("./native-actions.js").observe;
  vcl: { id: string; read: () => Promise<FixtureState> };
  refused: typeof import("./native-actions.js").refused;
  center: typeof import("./native-actions.js").center;
  find: typeof import("./native-actions.js").find;
}) {
  const { observe, vcl, refused, center, find } = suiteContext;

  const o = await observe(vcl.id);
  const error = await refused(
    "macos_click",
    { observationId: o.observationId, ...center(find(o, "Pointer probe")) },
    "pointer_requires_foreground",
  );
  assert.equal(
    (await vcl.read()).events.filter((event) => event.kind === "probe_down")
      .length,
    0,
  );
  return error;
}
