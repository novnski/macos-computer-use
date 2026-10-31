export async function scenario25(suiteContext: {
  observe: typeof import("./native-actions.js").observe;
  find: typeof import("./native-actions.js").find;
  label: string;
  fixtureTime: typeof import("./native-actions.js").fixtureTime;
  ok: typeof import("./native-actions.js").ok;
  eventsSince: typeof import("./native-actions.js").eventsSince;
  pass: number;
  hoverTable: typeof import("./native-actions.js").hoverTable;
}) {
  const {
    observe,
    find,
    label,
    fixtureTime,
    ok,
    eventsSince,
    pass,
    hoverTable,
  } = suiteContext;

  await Bun.sleep(300);
  const o = await observe();
  const target = find(o, label);
  const t = await fixtureTime();
  const data = await ok("macos_move", {
    observationId: o.observationId,
    elementId: target.elementId,
    durationMs: label === "Tool tip button" ? 2500 : 300,
    pointerRoute: "pid",
  });
  await Bun.sleep(300);
  const events = await eventsSince(t, [
    "hover_enter",
    "hover_move",
    "hover_exit",
  ]);
  const delivered = (await eventsSince(t, ["window_event"])).map(
    (event) => event.type,
  );
  const mine = events.filter((event) => event.view === label);
  const hover = data.hover as Record<string, unknown>;
  const row = {
    pass,
    target: label,
    entered: mine.some((event) => event.kind === "hover_enter"),
    moved: mine.some((event) => event.kind === "hover_move"),
    appeared: hover.appeared,
    help: hover.help,
    windowEvents: delivered,
    activeDuringHover: mine.some((event) => event.active),
  };
  hoverTable.push(row);
  return row;
}
