import assert from "node:assert/strict";
import type { FixtureState } from "./native-actions.js";
export async function scenario32(suiteContext: {
  fixtureCommand: typeof import("./native-actions.js").fixtureCommand;
  name: "GTK Stand-in" | "GTK Two Stand-in";
  until: typeof import("./native-actions.js").until;
  gtk: { id: string; read: () => Promise<FixtureState> };
  observe: typeof import("./native-actions.js").observe;
  center: typeof import("./native-actions.js").center;
  find: typeof import("./native-actions.js").find;
  shot: (
    identity: string,
    windowId: number,
  ) => Promise<{
    pixel: (point: { x: number; y: number }) => { x: number; y: number };
    captureId: string;
    pixelWidth: number;
    pixelHeight: number;
    bounds: { x: number; y: number; width: number; height: number };
  }>;
  refused: typeof import("./native-actions.js").refused;
}) {
  const {
    fixtureCommand,
    name,
    until,
    gtk,
    observe,
    center,
    find,
    shot,
    refused,
  } = suiteContext;

  await fixtureCommand("cover on", name);
  const covered = await until(
    gtk.read,
    (value) => Number(value.coverWindowNumber) > 0,
    "cover window",
  );
  const o = await observe(gtk.id);
  const target = center(find(o, "Canvas"));
  const image = await shot(gtk.id, Number(covered.mainWindowNumber));
  const error = await refused(
    "macos_click",
    { observationId: image.captureId, ...image.pixel(target) },
    "window_covered",
  );
  assert.equal(
    (await gtk.read()).events.filter((event) =>
      ["canvas_click", "cover_click"].includes(event.kind),
    ).length,
    0,
  );
  await fixtureCommand("cover off", name);
  return error;
}
