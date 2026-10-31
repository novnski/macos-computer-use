export async function scenario9(suiteContext: {
  timed: typeof import("./waits.js").timed;
  target: typeof import("./waits.js").target;
  condition: typeof import("./waits.js").condition;
}) {
  const { timed, target, condition } = suiteContext;

  const { row } = await timed(
    "element focused",
    ["focus_field", "first", 700],
    "focus_field",
    {
      app: target(),
      conditions: condition({
        kind: "element",
        state: "focused",
        match: { identifier: "waits.field" },
      }),
    },
  );
  return row;
}
