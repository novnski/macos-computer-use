import assert from "node:assert/strict";
import type { FixtureEvent, FixtureState } from "./native-actions.js";
export async function scenario30(suiteContext: {
  ok: typeof import("./native-actions.js").ok;
  observe: typeof import("./native-actions.js").observe;
  vcl: { id: string; read: () => Promise<FixtureState> };
  center: typeof import("./native-actions.js").center;
  find: typeof import("./native-actions.js").find;
  until: typeof import("./native-actions.js").until;
}) {
  const { ok, observe, vcl, center, find, until } = suiteContext;

  const before = (await ok("macos_permissions")).hardwarePointer as {
    x: number;
    y: number;
  };
  const o = await observe(vcl.id);
  const point = center(find(o, "Pointer probe"));
  const data = await ok("macos_click", {
    observationId: o.observationId,
    ...point,
    delivery: "foreground",
  });
  const pressed = await until(
    vcl.read,
    (value) => value.events.some((event) => event.kind === "probe_down"),
    "probe pressed",
  );
  const press = pressed.events.find(
    (event) => event.kind === "probe_down",
  ) as FixtureEvent & {
    pointer: { x: number; y: number };
  };
  // The stand-in reads the real pointer at the press, as LibreOffice does.
  assert.ok(
    Math.abs(press.pointer.x - point.x) <= 2 &&
      Math.abs(press.pointer.y - point.y) <= 2,
    JSON.stringify({ press, point }),
  );
  assert.equal((data.pointer as { movedPointer?: boolean }).movedPointer, true);
  const after = await until(
    async () =>
      (await ok("macos_permissions")).hardwarePointer as {
        x: number;
        y: number;
      },
    (value) => Math.hypot(value.x - before.x, value.y - before.y) <= 1.5,
    "pointer back",
  );
  return { press: press.pointer, point, before, after };
}
