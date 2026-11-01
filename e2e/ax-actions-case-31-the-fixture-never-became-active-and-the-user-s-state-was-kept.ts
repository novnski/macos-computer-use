import assert from "node:assert/strict";
import { assertUserFocusKept } from "./focus-guard.js";
export async function scenario31(suiteContext: {
  ok: typeof import("./ax-actions.js").ok;
  state: typeof import("./ax-actions.js").state;
  started: typeof import("./ax-actions.js").started;
  baseline: typeof import("./ax-actions.js").baseline;
  suiteStart: typeof import("./ax-actions.js").suiteStart;
  fixturePid: typeof import("./ax-actions.js").fixturePid;
  userFront: typeof import("./ax-actions.js").userFront;
}) {
  const { ok, state, started, userFront } = suiteContext;

  const final = await ok("macos_permissions");
  const fixture = await state();
  const elapsed = (Date.now() - started) / 1000;
  const pointerSame =
    JSON.stringify(final.hardwarePointer) ===
    JSON.stringify(suiteContext.baseline.hardwarePointer);
  const userMovedPointer = Number(final.secondsSinceUserPointerMove) < elapsed;
  const detail = {
    fixtureActiveAtEnd: fixture.active,
    anyInvocationWhileActive: fixture.invocations.some((entry) => entry.active),
    frontmost: {
      suiteStart: suiteContext.suiteStart.frontmostPid,
      afterFixtureLaunch: suiteContext.baseline.frontmostPid,
      after: final.frontmostPid,
      fixturePid: suiteContext.fixturePid,
    },
    pointer: {
      before: suiteContext.baseline.hardwarePointer,
      after: final.hardwarePointer,
      unchanged: pointerSame,
      userMovedDuringRun: userMovedPointer,
    },
    menuTrackingAtEnd: fixture.tracking,
  };
  assert.equal(fixture.active, false);
  assert.equal(detail.anyInvocationWhileActive, false);
  assert.notEqual(final.frontmostPid, suiteContext.fixturePid);
  // Fails when a test app took the foreground; a switch by the user is reported instead.
  const focus = assertUserFocusKept(userFront, "suite end");
  Object.assign(detail.frontmost, {
    user: userFront,
    end: focus.after,
    userSwitched: focus.userSwitched,
  });
  // Only the user can move the hardware pointer here; nothing in this suite posts pointer moves.
  assert.ok(pointerSame || userMovedPointer, JSON.stringify(detail.pointer));
  return detail;
}
