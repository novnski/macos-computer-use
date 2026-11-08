// Ordered agent-desk scenario phase 2; the entry owns cleanup and artifacts.

import { execFileSync } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";
import { causal, eventually } from "./agent-desk-support.js";
import { foregroundSkipReason, frontmostApp } from "./focus-guard.js";

export async function guardphase2(suiteContext: {
  foreground: typeof import("./agent-desk.js").foreground;
  note: typeof import("./agent-desk.js").note;
  pressButton: typeof import("./agent-desk.js").pressButton;
  fixtures: typeof import("./agent-desk.js").fixtures;
  fixtureState: typeof import("./agent-desk.js").fixtureState;
  userFront: import("../e2e/focus-guard").FrontmostApp;
  collect: typeof import("./agent-desk.js").collect;
  desk: typeof import("./agent-desk.js").desk;
  events: typeof import("./agent-desk.js").events;
  aPid: number;
  check: typeof import("./agent-desk.js").check;
  guardStatus: typeof import("./agent-desk.js").guardStatus;
  command: typeof import("./agent-desk.js").command;
  call: typeof import("./agent-desk.js").call;
  probe: typeof import("./agent-desk.js").probe;
}) {
  const {
    foreground,
    note,
    pressButton,
    fixtures,
    fixtureState,
    userFront,
    collect,
    desk,
    events,
    aPid,
    check,
    guardStatus,
    command,
    call,
    probe,
  } = suiteContext;

  if (!foreground) {
    for (const name of [
      "self-activation right after an agent action is reverted",
      "activation outside the causal window is left to the user",
      "agent-requested activation is not reverted",
    ])
      note(name, "skip", foregroundSkipReason);
  } else {
    // The agent presses "Activate Later"; the app then takes focus by itself. The guard reports
    // in the session's next result, usually this very click, so it is collected too.
    collect(await pressButton(fixtures.activator.id, "Activate Later"));
    const activated = await eventually(
      () => fixtureState(fixtures.activator.id),
      (s) => (s?.activations.length ?? 0) >= 1,
      6000,
    );
    if (!activated.ok)
      note(
        "self-activation right after an agent action is reverted",
        "capability-unavailable",
        activated.value?.activationAttempts,
      );
    else {
      const back = await eventually(
        frontmostApp,
        (f) => f.pid === userFront.pid,
        4000,
      );
      const reported = await eventually(
        async () => {
          collect(await desk("status"));
          return events;
        },
        (list) =>
          list.some(
            (e) => e.type === "target_self_activated" && e.targetPid === aPid,
          ),
        3000,
      );
      const event = reported.value.find(
        (e) => e.type === "target_self_activated" && e.targetPid === aPid,
      );
      check(
        "self-activation right after an agent action is reverted",
        back.ok &&
          event?.restored === true &&
          event?.previousPid === userFront.pid,
        {
          event,
          now: back.value,
          attempts: activated.value?.activationAttempts,
        },
      );
    }
    // No agent action for longer than the causal window: like a keyboard-only or launcher
    // switch by the user, the activation must stay. The guard's status says when it closed.
    await eventually(
      guardStatus,
      (status) => causal(status, fixtures.activator.id) === false,
      6000,
    );
    const before = (await fixtureState(fixtures.activator.id))?.activations
      .length;
    await command(fixtures.activator.id, "activate 0");
    const userLike = await eventually(
      () => fixtureState(fixtures.activator.id),
      (s) => (s?.activations.length ?? 0) > (before ?? 0),
      6000,
    );
    if (!userLike.ok)
      note(
        "activation outside the causal window is left to the user",
        "capability-unavailable",
        userLike.value?.activationAttempts,
      );
    else {
      await sleep(1200);
      const reported = await eventually(
        async () => {
          collect(await desk("status"));
          return events;
        },
        (list) =>
          list.some(
            (e) =>
              e.type === "target_activated_by_user" &&
              e.reason === "no_agent_action_in_window",
          ),
        3000,
      );
      check(
        "activation outside the causal window is left to the user",
        frontmostApp().pid === aPid && reported.ok,
        { now: frontmostApp() },
      );
    }
    // The lab's case (smoke-1 on 6f91869): the user's front app is a current app that has not
    // yielded activation (Safari there). The windows fixture, built with the current SDK, stands
    // in for it, brought to the front the way a user does (open -a, LaunchServices).
    execFileSync("open", ["-a", fixtures.windows.path]);
    const userLikeFront = await eventually(
      () => fixtureState(fixtures.windows.id),
      (state) => state?.active === true,
      3000,
    );
    check(
      "the user-like front app became active through open -a",
      userLikeFront.ok,
      { ms: userLikeFront.ms, now: frontmostApp() },
    );
    const explicit = await call("macos_activate_app", {
      app: fixtures.activator.id,
    });
    // The result confirms the app is in front once it stayed there (round 3 answered
    // "dispatched" with isFrontmost false; docs/features/tool-loop.md, section 12c).
    const activatedApp = explicit.data.app as
      | { active?: boolean; pid?: number }
      | undefined;
    // Active for the window server too, which System Events, graders and keys follow: the
    // activator itself reports NSApp.isActive. lsappinfo (frontmostApp) already named an app whose
    // activation from the background worker left the keys with the previous app (smoke-1 on
    // 6f91869, 1d90419a; FrontApp.swift).
    const activeState = await eventually(
      () => fixtureState(fixtures.activator.id),
      (state) => state?.active === true,
      1500,
    );
    check(
      "macos_activate_app confirms the app is in front",
      explicit.ok &&
        explicit.data.status === "confirmed" &&
        (explicit.data.frontmost as { targetActivated?: boolean } | undefined)
          ?.targetActivated === true &&
        activatedApp?.active === true &&
        frontmostApp().pid === aPid &&
        activeState.ok,
      {
        result: explicit.data,
        now: frontmostApp(),
        activatorActive: activeState.value?.active,
        userLikeFrontActive: (await fixtureState(fixtures.windows.id))?.active,
        frontWindowOwner: probe().frontWindowOwner,
      },
    );
    const front = await eventually(frontmostApp, (f) => f.pid === aPid, 3000);
    await sleep(1200);
    check(
      "agent-requested activation is not reverted",
      front.ok && frontmostApp().pid === aPid,
      { now: frontmostApp() },
    );

    if (userFront.bundleId)
      await call("macos_activate_app", { app: userFront.bundleId });
  }
}
