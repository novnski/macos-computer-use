import assert from "node:assert/strict";
export async function scenario29(suiteContext: {
  call: typeof import("./ax-actions.js").call;
  app: typeof import("./ax-actions.js").app;
  state: typeof import("./ax-actions.js").state;
  until: typeof import("./ax-actions.js").until;
}) {
  const { call, app, state, until } = suiteContext;
  const nested = async () =>
    (await state()).invocations.filter((entry) => entry.name === "nested");

  // A read inside a cell is published only when the cell succeeds, and the previous check leaves
  // this session's look gate closed. The cell's observation-free invokeMenu needs a published look.
  const look = await call("macos_observe", { app: app(), format: "json" });
  assert.equal(look.ok, true, JSON.stringify(look.error));
  const nestedBefore = (await nested()).length;

  // Rows read `[index] @<observation>:<id> role ...` (docs/features/rust-javascript.md). An index
  // names a control in the read before it, and scrolling moves a row's frame (element_changed), so
  // each action reads first. Only what the checks need is written: output is clipped.
  const reply = await call("js", {
    code: `var fx = await cua.getApp(${JSON.stringify(app())});
const index = async (pattern) => Number((await fx.getAXState({ emit: false, disableDiffing: true })).match(pattern)[1]);
const areaRow = /\\[(\\d+)\\] @\\S+ AXScrollArea[^\\n]*Rows scroll area/;
const position = await fx.scrollTo(await index(areaRow), { vertical: 0.6 });
const reveal = await fx.scrollIntoView(await index(/\\[(\\d+)\\] @\\S+ AXStaticText[^\\n]*value="Row 7"/));
const page = await fx.scrollPage(await index(areaRow), "down");
const menu = await fx.getMenu({ menu: "Actions", emit: false });
const invoked = await fx.invokeMenu("Actions > More > Nested Command");
nodeRepl.write("AXA" + JSON.stringify({ position: position.scroll, reveal: reveal.scroll, page: page.scroll, menu, invoked: { dispatched: invoked.dispatched, active: invoked.app.active } }));`,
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
  assert.equal(result.reveal.revealed, true);
  assert.equal(result.page.strategy, "scroll_bar");
  assert.equal(result.page.directionMatched, true);
  // getMenu reads menu paths (cua.help "system"); macos_menu's list keeps the shortcuts, which the
  // "menu listing with shortcuts" check verifies.
  assert.match(String(result.menu), /^Actions > Delegate Command$/m);
  assert.match(String(result.menu), /^Actions > Disabled Command disabled$/m);
  assert.equal(result.invoked.dispatched, true);
  assert.equal(result.invoked.active, false);
  await until(
    nested,
    (rows) => rows.length >= nestedBefore + 1,
    "nested command reached the fixture",
  );
  await Bun.sleep(250);
  const ran = await nested();
  assert.equal(ran.length, nestedBefore + 1, "the command ran exactly once");
  assert.equal(ran.at(-1)?.active, false, "the app stayed inactive");
  return {
    menuText: result.menu,
    positionAchieved: result.position.achieved,
    reveal: result.reveal.strategy,
  };
}
