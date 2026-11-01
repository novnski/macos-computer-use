import assert from "node:assert/strict";
export async function scenario7(suiteContext: {
  item: { path: string[]; ran?: string; error?: string; before?: string };
  fixtureCommand: typeof import("./ax-actions.js").fixtureCommand;
  state: typeof import("./ax-actions.js").state;
  observe: typeof import("./ax-actions.js").observe;
  refused: typeof import("./ax-actions.js").refused;
  ok: typeof import("./ax-actions.js").ok;
  invocationsSince: typeof import("./ax-actions.js").invocationsSince;
  menuTable: typeof import("./ax-actions.js").menuTable;
}) {
  const {
    item,
    fixtureCommand,
    state,
    observe,
    refused,
    ok,
    invocationsSince,
    menuTable,
  } = suiteContext;

  if (item.before) await fixtureCommand(item.before);
  const count = (await state()).invocations.length;
  const o = await observe();
  const args = {
    action: "invoke",
    observationId: o.observationId,
    path: item.path,
  };
  let report: unknown;
  if (item.error) report = await refused("macos_menu", args, item.error);
  else report = await ok("macos_menu", args);
  if (item.error) {
    const details = (
      report as { details?: { outcome?: string; replay?: boolean } }
    ).details;
    assert.equal(details?.outcome, "refused");
    assert.equal(details?.replay, false);
  }
  await Bun.sleep(400);
  const ran = await invocationsSince(count);
  if (item.before) await fixtureCommand("context off");
  const row = {
    kind: "invoke",
    path: item.path.join(" > "),
    expected: item.ran ?? item.error,
    report,
    ran: ran.map((entry) => entry.name),
    ranWhileActive: ran.some((entry) => entry.active),
  };
  menuTable.push(row);
  if (item.ran) {
    assert.deepEqual(row.ran, [item.ran]);
    assert.equal(row.ranWhileActive, false, "ran without activating the app");
    const result = report as {
      dispatched?: boolean;
      keyRoute?: {
        route?: string;
        menuPath?: string[];
        targetWasBackground?: boolean;
        frontmostChanged?: boolean;
      };
    };
    assert.equal(result.dispatched, true);
    assert.equal(result.keyRoute?.route, "menu");
    assert.deepEqual(result.keyRoute?.menuPath, item.path);
    assert.equal(result.keyRoute?.targetWasBackground, true);
    assert.equal(result.keyRoute?.frontmostChanged, false);
  } else assert.deepEqual(row.ran, [], "nothing ran");
  return row;
}
