import assert from "node:assert/strict";
export async function scenario29(suiteContext: {
  call: typeof import("./ax-actions.js").call;
  app: typeof import("./ax-actions.js").app;
}) {
  const { call, app } = suiteContext;

  const reply = await call("js", {
    code: `var fx = await cua.getApp(${JSON.stringify(app())});
const text = await fx.getAXState({ emit: false, disableDiffing: true });
const areaId = Number(text.match(/\\[(\\d+)\\] AXScrollArea[^\\n]*Rows scroll area/)[1]);
const rowId = Number(text.match(/\\[(\\d+)\\] AXStaticText[^\\n]*value="Row 7"/)[1]);
const position = await fx.scrollTo(areaId, { vertical: 0.6 });
const reveal = await fx.scrollIntoView(rowId);
const page = await fx.scrollPage(areaId, "d");
const menu = await fx.getMenu({ menu: "Actions", emit: false });
const invoked = await fx.invokeMenu("Actions > More > Nested Command");
nodeRepl.write("AXA" + JSON.stringify({ position, reveal, page, menu, invoked }));`,
  });
  const texts = (
    (reply.data?.content as { type: string; text?: string }[] | undefined) ?? []
  )
    .filter((item) => item.type === "text")
    .map((item) => item.text ?? "");
  const raw = texts.find((text) => text.startsWith("AXA"));
  assert.ok(
    raw,
    JSON.stringify({
      reply: reply.error,
      texts: texts.map((t) => t.slice(0, 400)),
    }),
  );
  const result = JSON.parse(raw.slice(3));
  assert.equal(result.position.withinTolerance, true);
  assert.equal(result.reveal.strategy, "scroll_to_visible");
  assert.equal(result.page.strategy, "scroll_bar");
  assert.ok(
    String(result.menu).includes("Delegate Command  cmd+j"),
    result.menu,
  );
  assert.ok(String(result.menu).includes("[disabled]"));
  assert.equal(result.invoked.appActivated, false);
  return {
    menuText: result.menu,
    positionAchieved: result.position.achieved,
    reveal: result.reveal.strategy,
  };
}
