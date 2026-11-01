import assert from "node:assert/strict";
export async function scenario11(suiteContext: {
  timed: typeof import("./waits.js").timed;
  target: typeof import("./waits.js").target;
  condition: typeof import("./waits.js").condition;
}) {
  const { timed, target, condition } = suiteContext;

  const created = await timed(
    "sheet created",
    ["open_sheet", 700],
    "open_sheet",
    {
      app: target(),
      conditions: condition({
        kind: "window",
        event: "created",
        type: "sheet",
      }),
    },
  );
  assert.equal(created.result.data.conditions[0].detail.surface.type, "sheet");
  const closed = await timed(
    "sheet closed",
    ["close_sheet", 700],
    "close_sheet",
    {
      app: target(),
      conditions: condition({
        kind: "window",
        event: "closed",
        type: "sheet",
      }),
    },
  );
  return { created: created.row, closed: closed.row };
}
