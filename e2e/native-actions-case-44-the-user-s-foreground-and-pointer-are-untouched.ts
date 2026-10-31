import assert from "node:assert/strict";
import { assertUserFocusKept } from "./focus-guard.js";
export async function scenario44(suiteContext: {
  ok: typeof import("./native-actions.js").ok;
  started: typeof import("./native-actions.js").started;
  baseline: typeof import("./native-actions.js").baseline;
  state: typeof import("./native-actions.js").state;
  userFront: typeof import("./native-actions.js").userFront;
  fixture: typeof import("./native-actions.js").fixture;
  domainState: typeof import("./native-actions.js").domainState;
  userPrior: Record<string, unknown>;
}) {
  const { ok, started, state, userFront, domainState, userPrior } =
    suiteContext;

  const final = await ok("macos_permissions");
  const elapsed = (Date.now() - started) / 1000;
  const pointerSame =
    JSON.stringify(final.hardwarePointer) ===
    JSON.stringify(suiteContext.baseline.hardwarePointer);
  const userMovedPointer = Number(final.secondsSinceUserPointerMove) < elapsed;
  const s = await state();
  const activeEvents = s.events.filter((event) => event.active);
  const focus = assertUserFocusKept(userFront, "suite end");
  assert.equal(s.active, false);
  assert.equal(activeEvents.length, 0, JSON.stringify(activeEvents));
  assert.notEqual(final.frontmostPid, suiteContext.fixture?.pid);
  assert.ok(
    pointerSame || userMovedPointer,
    JSON.stringify({
      before: suiteContext.baseline.hardwarePointer,
      after: final.hardwarePointer,
    }),
  );
  assert.deepEqual(domainState(), userPrior);
  return {
    pointer: {
      before: suiteContext.baseline.hardwarePointer,
      after: final.hardwarePointer,
      unchanged: pointerSame,
      userMovedDuringRun: userMovedPointer,
    },
    focus,
  };
}
