import { execFileSync } from "node:child_process";
import type { FixtureState, FixtureWindow, WindowJSON } from "./topology.js";
export async function phase6(suiteContext: {
  foreground: typeof import("./topology.js").foreground;
  menuHelper: typeof import("./topology.js").menuHelper;
  workerPid: typeof import("./topology.js").workerPid;
  check: typeof import("./topology.js").check;
  until: typeof import("./topology.js").until;
  control: typeof import("./topology.js").control;
  byTitle: (s: FixtureState, title: string) => FixtureWindow;
  fixtureState: typeof import("./topology.js").fixtureState;
  windowOp: (
    args: Record<string, unknown>,
    error?: string,
  ) => Promise<{
    status: string;
    matched: boolean;
    settled: boolean;
    after: WindowJSON;
    before: WindowJSON;
    onTargetDisplay?: boolean;
    frontmost: { changed: boolean };
    appWindowOrder?: number[];
    closed?: boolean;
  }>;
  fixed: FixtureWindow;
  call: typeof import("./topology.js").call;
  near: typeof import("./topology.js").near;
  skipped: typeof import("./topology.js").skipped;
  otherChanges: typeof import("./topology.js").otherChanges;
  outcome: typeof import("./topology.js").outcome;
}) {
  const {
    foreground,
    menuHelper,
    check,
    until,
    control,
    byTitle,
    fixtureState,
    windowOp,
    fixed,
    call,
    near,
    skipped,
    otherChanges,
  } = suiteContext;

  // Operator Pause, then per-app Stop, through the isolated worker's real status menu. An open
  // status menu takes keyboard focus from the user.
  if (foreground) {
    const pause = JSON.parse(
      execFileSync(
        menuHelper,
        ["menu", String(suiteContext.workerPid), "Pause computer use"],
        { encoding: "utf8" },
      ),
    );
    check("operator paused from the status menu", pause.ok === true, pause);
    // The menu press returns before the worker's main thread applies it.
    await until(
      () => control.request("feedback"),
      (row) => row.paused === true,
      "worker paused",
      3000,
    );
    const beforePause = byTitle(await fixtureState(), "Fixed").frame;
    await windowOp(
      {
        operation: "set_frame",
        windowId: fixed.windowNumber,
        x: beforePause.x + 30,
      },
      "operator_paused",
    );
    await call("macos_layout", {}, "operator_paused");
    const resume = JSON.parse(
      execFileSync(
        menuHelper,
        ["menu", String(suiteContext.workerPid), "Resume computer use"],
        { encoding: "utf8" },
      ),
    );
    check("operator resumed", resume.ok === true, resume);
    check(
      "paused window operation changed nothing",
      near(byTitle(await fixtureState(), "Fixed").frame, beforePause),
    );
    const feedback = await control.request("feedback");
    const target = (
      feedback.targets as { name: string; pids?: number[] }[]
    ).find((row) => row.name === "macOS Computer Use Topology Fixture");
    check(
      "fixture appears in the status menu",
      Boolean(target),
      feedback.targets,
    );
    const stop = JSON.parse(
      execFileSync(
        menuHelper,
        [
          "menu",
          String(suiteContext.workerPid),
          "macOS Computer Use Topology Fixture",
          "Stop using macOS Computer Use Topology Fixture",
        ],
        { encoding: "utf8" },
      ),
    );
    check("operator stopped the fixture app", stop.ok === true, stop);
    await until(
      () => control.request("feedback"),
      (row) =>
        !(row.targets as { name: string }[]).some(
          (entry) => entry.name === "macOS Computer Use Topology Fixture",
        ),
      "fixture left the status menu",
      3000,
    );
    await windowOp(
      {
        operation: "set_frame",
        windowId: fixed.windowNumber,
        x: beforePause.x + 30,
      },
      "app_stopped_by_user",
    );
    check(
      "stopped window operation changed nothing",
      near(byTitle(await fixtureState(), "Fixed").frame, beforePause),
    );
  } else
    skipped.push(
      "operator Pause and per-app Stop through the status menu: takes keyboard focus; set MACOS_COMPUTER_USE_E2E_FOREGROUND=1",
    );

  check(
    "no other app window changed during the run",
    otherChanges.length === 0,
    otherChanges,
  );
  suiteContext.outcome = "passed";
}
