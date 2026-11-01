import assert from "node:assert/strict";
export async function scenario6(suiteContext: {
  timed: typeof import("./waits.js").timed;
  target: typeof import("./waits.js").target;
  condition: typeof import("./waits.js").condition;
}) {
  const { timed, target, condition } = suiteContext;

  const { row, result } = await timed(
    "element valueChanged",
    ["set_label", "Status: done", 700],
    "set_label",
    {
      app: target(),
      conditions: condition({
        kind: "element",
        state: "valueChanged",
        match: { identifier: "waits.status" },
      }),
    },
  );
  assert.equal(result.data.conditions[0].detail.element.value, "Status: done");
  assert.equal(result.data.conditions[0].detail.baselineValue, "Status: idle");
  return row;
}
