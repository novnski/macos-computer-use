import assert from "node:assert/strict";
import { assertUserFocusKept } from "./focus-guard.js";
import type { Observation } from "./run.js";
export async function phase2(suiteContext: {
  typedLines: Record<string, unknown>;
  call: typeof import("./run.js").call;
  fixtureCommand: typeof import("./run.js").fixtureCommand;
  eventually: typeof import("./run.js").eventually;
  observe: typeof import("./run.js").observe;
  state: Observation;
  element: typeof import("./run.js").element;
  fixtureState: typeof import("./run.js").fixtureState;
  scrollDirections: typeof import("./run.js").scrollDirections;
  steps: typeof import("./run.js").steps;
  daemonRun: typeof import("./run.js").daemonRun;
  stdioCovers: typeof import("./run.js").stdioCovers;
  wrongWayScroll: typeof import("./run.js").wrongWayScroll;
  beforeBackground: Record<string, unknown>;
  fixture: typeof import("./run.js").fixture;
  backgroundStarted: number;
}) {
  const {
    typedLines,
    call,
    fixtureCommand,
    eventually,
    observe,
    element,
    fixtureState,
    scrollDirections,
    steps,
    daemonRun,
    stdioCovers,
    wrongWayScroll,
    beforeBackground,
    backgroundStarted,
  } = suiteContext;

  assert.ok(
    (typedLines.events as { type: number; key?: number }[]).some(
      (event) => event.type === 10 && event.key === 36,
    ),
    "the line break arrived as the Return key",
  );
  assert.equal(
    (await call("macos_feedback")).data.statusItemVisible,
    true,
    "menu-bar item is visible while a task is active",
  );
  // The agent cursor is drawn only above a target window the user can see: never over another
  // Space such as the user's full-screen video, and not for a hidden app.
  const onScreen = (s: Observation) =>
    (s.windows as { onScreen?: boolean }[]).some((item) => item.onScreen);
  for (const visible of [true, false]) {
    if (!visible) {
      await fixtureCommand("hide");
      await eventually(observe, (s) => !onScreen(s), "fixture hidden");
    }
    suiteContext.state = await observe();
    const target = element(
      suiteContext.state,
      (item) => item.role === "AXButton" && item.title === "Increment",
      "increment button",
    );
    const before = Number((await fixtureState()).clicks);
    await call("macos_click", {
      observationId: suiteContext.state.observationId,
      elementId: target.elementId,
    });
    await eventually(
      fixtureState,
      (value) => Number(value.clicks) === before + 1,
      visible ? "click on visible window" : "click on hidden app",
    );
    assert.equal(
      (await call("macos_feedback")).data.cursorVisible,
      visible,
      visible
        ? "cursor is drawn above a visible target window"
        : "no cursor is drawn for a target the user cannot see",
    );
  }
  await fixtureCommand("unhide");
  await eventually(observe, onScreen, "fixture shown again");
  const backgroundScroll = await scrollDirections();
  steps.push({
    backgroundScrollDirections: backgroundScroll,
    wrongWayScroll: daemonRun
      ? stdioCovers
      : await wrongWayScroll(
          backgroundScroll[0].scroll as Record<string, unknown>,
        ),
  });
  const afterBackground = (await call("macos_permissions")).data;
  if (afterBackground.frontmostPid !== beforeBackground.frontmostPid) {
    // The user may switch apps while the suite runs; only a test app taking the foreground fails.
    assert.notEqual(
      afterBackground.frontmostPid,
      suiteContext.fixture?.pid,
      "background input must preserve global focus",
    );
    steps.push({
      backgroundFocusVerification: assertUserFocusKept(
        { bundleId: "", pid: Number(beforeBackground.frontmostPid) },
        "background input",
      ),
    });
  }
  // Hardware idle time (no permission needed): a real user move during the steps is not ours.
  if (
    Number(afterBackground.secondsSinceUserPointerMove) <
    (Date.now() - backgroundStarted) / 1000
  ) {
    steps.push({
      backgroundPointerVerification:
        "concurrent physical/user pointer movement observed",
      before: beforeBackground.hardwarePointer,
      after: afterBackground.hardwarePointer,
    });
  } else {
    assert.deepEqual(
      afterBackground.hardwarePointer,
      beforeBackground.hardwarePointer,
      "background input must not move hardware pointer",
    );
  }
}
