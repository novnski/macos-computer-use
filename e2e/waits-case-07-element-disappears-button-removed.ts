export async function scenario7(suiteContext: {
  timed: typeof import("./waits.js").timed;
  target: typeof import("./waits.js").target;
  condition: typeof import("./waits.js").condition;
}) {
  const { timed, target, condition } = suiteContext;

  const { row } = await timed(
    "element disappears",
    ["remove_button", 700],
    "remove_button",
    {
      app: target(),
      conditions: condition({
        kind: "element",
        state: "disappears",
        match: { role: "AXButton", title: "Ready" },
      }),
    },
  );
  return row;
}
