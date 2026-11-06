import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import type { Json } from "./batch-support.js";
export async function scenario25(suiteContext: {
  reset: typeof import("./batch.js").reset;
  dir: typeof import("./batch.js").dir;
  command: typeof import("./batch.js").command;
  eventually: typeof import("./batch.js").eventually;
  readState: typeof import("./batch.js").readState;
  events: typeof import("./batch.js").events;
  observe: typeof import("./batch.js").observe;
  element: typeof import("./batch.js").element;
  center: typeof import("./batch.js").center;
  call: typeof import("./batch.js").call;
  ok: typeof import("./batch.js").ok;
}) {
  const {
    reset,
    dir,
    command,
    eventually,
    readState,
    events,
    observe,
    element,
    center,
    call,
    ok,
  } = suiteContext;

  await reset();
  const versions = resolve(dir, "QtCore.framework/Versions/5");
  await mkdir(versions, { recursive: true });
  await writeFile(resolve(versions, "QtCore"), new Uint8Array(4096));
  const mapped = Date.now();
  await command("qt_stand_in", resolve(versions, "QtCore"));
  await eventually(
    readState,
    (value) => events(value, "qt_stand_in", mapped).length > 0,
    "Qt stand-in mapped",
  );
  // An app found not to be Qt is checked again after 2 s (the No-op clicks above).
  await Bun.sleep(2100);
  let observation = await observe();
  const noop = element(observation, "AXButton", "No-op");
  const point = center(noop);
  const pressed = await call("macos_click", {
    observationId: observation.observationId,
    elementId: noop.elementId,
  });
  ok(pressed, "AXPress on No-op");
  const { kind } = pressed.data.effect;
  if (kind !== "no_visible_change") {
    // Evidence only: the assertion below still fails. Two reads with no action between them show
    // whether the tree differs by itself. Element IDs, roles and field names, never values.
    await Bun.sleep(2100);
    const first: Json = await observe();
    await Bun.sleep(1300);
    const second: Json = await observe();
    const rows = (read: Json) =>
      new Map<string, Json>(
        read.elements.map((row: Json) => [row.elementId, row]),
      );
    const before = rows(first);
    const after = rows(second);
    const differences = [...new Set([...before.keys(), ...after.keys()])]
      .map((elementId) => {
        const left = before.get(elementId);
        const right = after.get(elementId);
        const fields = Object.keys({ ...left, ...right }).filter(
          (key) => JSON.stringify(left?.[key]) !== JSON.stringify(right?.[key]),
        );
        return {
          elementId,
          role: (left ?? right)?.role,
          subrole: (left ?? right)?.subrole,
          fields: left && right ? fields : left ? ["removed"] : ["added"],
        };
      })
      .filter((row) => row.fields.length > 0);
    await writeFile(
      resolve(dir, "qt-effect-read-twice.json"),
      JSON.stringify(differences, null, 2),
    );
  }
  assert.equal(kind, "no_visible_change", `effect ${JSON.stringify({ kind })}`);
  assert.match(
    String(pressed.data.message),
    /is a Qt app/,
    `keys: ${Object.keys(pressed.data).join()}`,
  );
  const named = pressed.data.message.match(/x (-?\d+), y (-?\d+)\)/);
  assert.ok(named, pressed.data.message);
  assert.ok(
    Math.abs(Number(named[1]) - point.x) <= 1 &&
      Math.abs(Number(named[2]) - point.y) <= 1,
    `${named[0]} versus ${JSON.stringify(point)}`,
  );
  // The named point reaches the control; pointer input that changed nothing asks for a look.
  const before = Date.now();
  observation = await observe();
  const clicked = await call("macos_click", {
    observationId: observation.observationId,
    x: Number(named[1]),
    y: Number(named[2]),
  });
  ok(clicked, "coordinate click at the named point");
  assert.match(
    clicked.data.message,
    /look at a screenshot/,
    clicked.data.message,
  );
  await eventually(
    readState,
    (value) => events(value, "noop", before).length === 1,
    "the coordinate click pressed No-op once",
  );
  return { pressed: pressed.data.message, clicked: clicked.data.message };
}
