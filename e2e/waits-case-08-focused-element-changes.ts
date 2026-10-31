export async function scenario8(suiteContext: {
  timed: typeof import("./waits.js").timed;
  target: typeof import("./waits.js").target;
  condition: typeof import("./waits.js").condition;
}) {
  const { timed, target, condition } = suiteContext;

  const { row, result } = await timed(
    "focusChanged",
    ["focus_field", "second", 700],
    "focus_field",
    {
      app: target(),
      conditions: condition({
        kind: "focusChanged",
        match: { identifier: "waits.focus-target" },
      }),
    },
  );
  return { ...row, focused: result.data.conditions[0].detail.element };
}
