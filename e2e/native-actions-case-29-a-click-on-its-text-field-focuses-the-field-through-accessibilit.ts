import assert from "node:assert/strict";
import { productRuntime } from "../scripts/product-entrypoints.js";
import type { FixtureState } from "./native-actions.js";
export async function scenario29(suiteContext: {
  fixtureCommand: typeof import("./native-actions.js").fixtureCommand;
  observe: typeof import("./native-actions.js").observe;
  vcl: { id: string; read: () => Promise<FixtureState> };
  ok: typeof import("./native-actions.js").ok;
  find: typeof import("./native-actions.js").find;
  until: typeof import("./native-actions.js").until;
}) {
  const { fixtureCommand, observe, vcl, ok, find, until } = suiteContext;

  await fixtureCommand("focus none", "VCL Stand-in");
  const o = await observe(vcl.id);
  const data = await ok("macos_click", {
    observationId: o.observationId,
    elementId: find(o, "AppKit text field").elementId,
  });
  if (productRuntime() === "rust") {
    assert.equal(data.action, "AXFocusForClick", JSON.stringify(data));
    assert.equal(data.dispatched, true);
  } else {
    assert.equal(
      (data.selection as { route?: string } | undefined)?.route,
      "accessibility_focus",
      JSON.stringify(data),
    );
  }
  await until(vcl.read, (value) => value.focus === "field", "field focused");
  return data;
}
