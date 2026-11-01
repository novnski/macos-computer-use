export async function scenario10(suiteContext: {
  timed: typeof import("./waits.js").timed;
  target: typeof import("./waits.js").target;
  condition: typeof import("./waits.js").condition;
}) {
  const { timed, target, condition } = suiteContext;

  const created = await timed(
    "window created",
    ["open_window", 700],
    "open_window",
    {
      app: target(),
      conditions: condition({
        kind: "window",
        event: "created",
        type: "window",
        title: "Waits Secondary",
      }),
    },
  );
  const closed = await timed(
    "window closed",
    ["close_window", 700],
    "close_window",
    {
      app: target(),
      conditions: condition({
        kind: "window",
        event: "closed",
        title: "Waits Secondary",
      }),
    },
  );
  return { created: created.row, closed: closed.row };
}
