import assert from "node:assert/strict";
export async function scenario8(suiteContext: {
  state: typeof import("./ax-actions.js").state;
  observe: typeof import("./ax-actions.js").observe;
  item: { key: string; ran?: string; error?: string };
  refused: typeof import("./ax-actions.js").refused;
  ok: typeof import("./ax-actions.js").ok;
  upperKeyShortcut: string | undefined;
  menuTable: typeof import("./ax-actions.js").menuTable;
}) {
  const { state, observe, item, refused, ok, upperKeyShortcut, menuTable } =
    suiteContext;

  const count = (await state()).invocations.length;
  const field = (await state()).field;
  const o = await observe();
  const args = {
    observationId: o.observationId,
    delivery: "background",
    key: item.key,
  };
  let report: unknown;
  if (item.error) report = await refused("macos_press_key", args, item.error);
  else report = await ok("macos_press_key", args);
  await Bun.sleep(400);
  const after = await state();
  const ran = after.invocations.slice(count).map((entry) => entry.name);
  const row = {
    kind: "press_key",
    key: item.key,
    expected: item.ran ?? item.error,
    report,
    ran,
    fieldChanged: after.field !== field,
    upperKeyShortcut,
  };
  menuTable.push(row);
  if (item.ran) {
    assert.deepEqual(ran, [item.ran]);
    const expected: Record<string, string[]> = {
      "cmd+j": ["Actions", "Delegate Command"],
      "ctrl+cmd+right": ["Actions", "Arrow Command"],
      "cmd+alt+n": ["Actions", "More", "Nested Command"],
      "cmd+shift+k": ["Actions", "Upper Key Command"],
    };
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
    assert.deepEqual(result.keyRoute?.menuPath, expected[item.key]);
    assert.equal(result.keyRoute?.targetWasBackground, true);
    assert.equal(result.keyRoute?.frontmostChanged, false);
  } else assert.deepEqual(ran, []);
  assert.equal(row.fieldChanged, false);
  return row;
}
