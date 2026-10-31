import assert from "node:assert/strict";
export async function scenario5(suiteContext: {
  timed: typeof import("./waits.js").timed;
  target: typeof import("./waits.js").target;
  condition: typeof import("./waits.js").condition;
}) {
  const { timed, target, condition } = suiteContext;

  const { row, result } = await timed(
    "element enabled",
    ["enable_button", 700],
    "enable_button",
    {
      app: target(),
      conditions: condition({
        kind: "element",
        state: "enabled",
        match: { identifier: "waits.proceed" },
      }),
    },
  );
  assert.equal(
    (result.data.conditions[0].detail.element as { enabled: boolean }).enabled,
    true,
  );
  return row;
}
