import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { foregroundSkipReason } from "./focus-guard.js";
export async function scenario30(suiteContext: {
  state: typeof import("./ax-actions.js").state;
  probe: typeof import("./ax-actions.js").probe;
  fixturePid: typeof import("./ax-actions.js").fixturePid;
  statePath: typeof import("./ax-actions.js").statePath;
  foregroundAllowed: typeof import("./ax-actions.js").foregroundAllowed;
  menuTable: typeof import("./ax-actions.js").menuTable;
  skipped: typeof import("./ax-actions.js").skipped;
}) {
  const { state, probe, statePath, foregroundAllowed, menuTable, skipped } =
    suiteContext;

  // The worker's own menu route must never have started menu tracking (an open menu).
  const tracking = (await state()).menuEvents.filter(
    (event) => event.event === "beginTracking",
  );
  assert.deepEqual(tracking, [], "worker menu routes opened no menu");
  const output = JSON.parse(
    execFileSync(
      probe,
      [
        String(suiteContext.fixturePid),
        statePath,
        ...(foregroundAllowed ? ["--foreground"] : []),
      ],
      { encoding: "utf8", timeout: 60000 },
    ),
  );
  if (output.trusted !== true) {
    menuTable.push({
      kind: "validation-strategies",
      blocked: "The test process has no Accessibility grant",
    });
    return { blocked: true };
  }
  for (const row of output.strategies)
    menuTable.push({ kind: "validation-strategy", ...row });
  for (const row of output.strategies) {
    if (row.skipped) {
      skipped.push(`menu strategy "${row.strategy}" ${foregroundSkipReason}`);
      continue;
    }
    assert.equal(row.frontmostChanged, false, `${row.strategy} moved focus`);
    assert.equal(
      row.fixtureWindowRaised,
      false,
      `${row.strategy} raised the window`,
    );
    assert.equal(
      row.fixtureActivated,
      false,
      `${row.strategy} activated the app`,
    );
    assert.equal(
      row.commandRan,
      false,
      `${row.strategy} ran the window command`,
    );
  }
  return output.strategies;
}
