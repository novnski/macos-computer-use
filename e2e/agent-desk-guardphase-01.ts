// Ordered agent-desk scenario phase 1; the entry owns cleanup and artifacts.

import { execFileSync } from "node:child_process";
import { causal, deskDisplays, eventually } from "./agent-desk-support.js";
import { frontmostApp } from "./focus-guard.js";

export async function guardphase1(suiteContext: {
  guardStatus: typeof import("./agent-desk.js").guardStatus;
  check: typeof import("./agent-desk.js").check;
  fixtures: typeof import("./agent-desk.js").fixtures;
  fixtureState: typeof import("./agent-desk.js").fixtureState;
  fixturePids: typeof import("./agent-desk.js").fixturePids;
  call: typeof import("./agent-desk.js").call;
  pressButton: typeof import("./agent-desk.js").pressButton;
  collect: typeof import("./agent-desk.js").collect;
  desk: typeof import("./agent-desk.js").desk;
  events: typeof import("./agent-desk.js").events;
  probe: typeof import("./agent-desk.js").probe;
}) {
  const {
    guardStatus,
    check,
    fixtures,
    fixtureState,
    fixturePids,
    call,
    pressButton,
    collect,
    desk,
    events,
    probe,
  } = suiteContext;

  const idle = await guardStatus();
  check(
    "focus guard is idle before any agent session",
    idle.active === false && idle.sessions === 0,
    idle,
  );
  for (const fixture of [fixtures.windows, fixtures.activator])
    execFileSync("/usr/bin/open", ["-g", "-n", fixture.path]);
  const states = await Promise.all(
    [fixtures.windows, fixtures.activator].map((fixture) =>
      eventually(
        () => fixtureState(fixture.id),
        (s) => (s?.windows.length ?? 0) >= 1,
      ),
    ),
  );
  for (const state of states) if (state.value) fixturePids.add(state.value.pid);
  const aPid = states[1].value?.pid ?? 0;
  const userFront = frontmostApp();
  for (const fixture of [fixtures.windows, fixtures.activator])
    await eventually(
      () => call("macos_observe", { app: fixture.id, limit: 50 }),
      (r) => r.ok,
    );
  const on = await guardStatus();
  check(
    "focus guard is on for every agent target, with no opt-in",
    on.active &&
      [fixtures.windows.id, fixtures.activator.id].every((id) =>
        on.targets.some((t) => t.bundleId === id),
      ),
    on,
  );
  check(
    "focus guard will restore the user's frontmost app",
    on.previousApp?.pid === userFront.pid,
    { previousApp: on.previousApp, userFront },
  );
  check(
    "observing alone opens no agent-causal window",
    causal(on, fixtures.windows.id) === false &&
      causal(on, fixtures.activator.id) === false,
    on.targets,
  );
  const pressed = await pressButton(fixtures.windows.id, "Count");
  const pressedAt = Date.now();
  const afterPress = await guardStatus();
  const counted = await eventually(
    () => fixtureState(fixtures.windows.id),
    (s) => (s?.clicks ?? 0) === 1,
  );
  check(
    "a background AX action opens the causal window for its target only",
    pressed.ok &&
      counted.ok &&
      causal(afterPress, fixtures.windows.id) === true &&
      causal(afterPress, fixtures.activator.id) === false,
    afterPress.targets,
  );
  check(
    "background observation and AX action kept the user's app in front",
    frontmostApp().pid === userFront.pid,
  );
  // The guard's own status says when the window closed (it reads no app, so it opens none).
  const closing = await eventually(
    guardStatus,
    (status) => causal(status, fixtures.windows.id) === false,
    6000,
  );
  const closedAfterMs = Date.now() - pressedAt;
  check(
    "the causal window closes 3 seconds after the action",
    closing.ok && closedAfterMs >= 2500 && closedAfterMs <= 4000,
    { closedAfterMs, targets: closing.value.targets },
  );
  collect(await desk("status"));
  check(
    "no focus guard event without an activation",
    !events.some((e) =>
      ["target_self_activated", "space_switch_reverted"].includes(e.type),
    ),
    events,
  );
  check(
    "guard mode created no virtual display",
    deskDisplays(probe()).length === 0,
  );
  return { aPid, userFront };
}
