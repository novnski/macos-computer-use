// Ordered waits scenario phase 2; the entry owns cleanup and artifacts.

import assert from "node:assert/strict";
import { assertUserFocusKept } from "./focus-guard.js";
import { scenario17 } from "./waits-case-17-app-not-responding-ax-messaging-timeout.js";
import { scenario18 } from "./waits-case-18-visual-settle-after-animation.js";
import { scenario19 } from "./waits-case-19-cua-app-waitfor-and-cua-waitfor-through-js.js";
import { scenario20 } from "./waits-case-20-background-target-while-another-app-is-frontmost.js";
import { scenario21 } from "./waits-case-21-a-click-from-the-same-client-is-answered-during-its-wait.js";
import { scenario22 } from "./waits-case-22-actions-stay-serialized-and-exclusive-during-a-wait.js";
import { scenario23 } from "./waits-case-23-turn-ended-cancels-an-in-flight-wait.js";
import { scenario24 } from "./waits-case-24-mcp-request-cancellation-ends-the-wait.js";
import { scenario25 } from "./waits-case-25-client-disconnect-mid-wait-releases-everything.js";
import { scenario26 } from "./waits-case-26-operator-per-app-stop-cancels-the-wait.js";
import { scenario27 } from "./waits-case-27-operator-pause-cancels-the-wait.js";
import {
  call,
  condition,
  event,
  helperBundle,
  readState,
} from "./waits-support.js";

export async function phase2(suiteContext: {
  run: typeof import("./waits.js").run;
  timed: typeof import("./waits.js").timed;
  target: typeof import("./waits.js").target;
  state: typeof import("./waits.js").state;
  skipVisual: typeof import("./waits.js").skipVisual;
  command: typeof import("./waits.js").command;
  main: typeof import("./waits.js").main;
  latencies: typeof import("./waits.js").latencies;
  dir: typeof import("./waits.js").dir;
  foreground: typeof import("./waits.js").foreground;
  launchFixture: typeof import("./waits.js").launchFixture;
  companionState: typeof import("./waits.js").companionState;
  pids: typeof import("./waits.js").pids;
  pid: typeof import("./waits.js").pid;
  watcher: typeof import("./waits.js").watcher;
  waitsIdle: typeof import("./waits.js").waitsIdle;
  waitRegistered: typeof import("./waits.js").waitRegistered;
  connect: typeof import("./waits.js").connect;
  resourcesClear: typeof import("./waits.js").resourcesClear;
  pressMenu: typeof import("./waits.js").pressMenu;
  cases: typeof import("./waits.js").cases;
  userFront: typeof import("./waits.js").userFront;
}) {
  const {
    run,
    timed,
    target,
    state,
    skipVisual,
    command,
    latencies,
    dir,
    foreground,
    launchFixture,
    companionState,
    pids,
    waitsIdle,
    waitRegistered,
    connect,
    resourcesClear,
    pressMenu,
    cases,
    userFront,
  } = suiteContext;

  await run("app not responding (AX messaging timeout)", async () =>
    scenario17({ timed, target, condition, event, state }),
  );

  await run("visual settle after animation", async () =>
    scenario18({
      skipVisual,
      command,
      state,
      call,
      get main() {
        return suiteContext.main;
      },
      set main(value) {
        suiteContext.main = value;
      },
      target,
      condition,
      event,
      latencies,
    }),
  );

  await run("cua app.waitFor and cua.waitFor through js", async () =>
    scenario19({
      dir,
      command,
      state,
      target,
      get main() {
        return suiteContext.main;
      },
      set main(value) {
        suiteContext.main = value;
      },
    }),
  );

  await run("background target while another app is frontmost", async () =>
    scenario20({
      foreground,
      launchFixture,
      companionState,
      pids,
      call,
      get main() {
        return suiteContext.main;
      },
      set main(value) {
        suiteContext.main = value;
      },
      get pid() {
        return suiteContext.pid;
      },
      set pid(value) {
        suiteContext.pid = value;
      },
      timed,
      target,
      condition,
      readState,
      state,
      command,
    }),
  );

  /** The Ready button (added if needed) in a fresh observation of `app` from `client`. */
  async function observeReady(client = suiteContext.main, app = target()) {
    const observed = await call(client, "macos_observe", { app });
    assert.equal(observed.ok, true, JSON.stringify(observed.error));
    const ready = (
      observed.data.elements as { elementId: string; title: string }[]
    ).find((item) => item.title === "Ready");
    assert.ok(ready, "Ready button observed");
    return {
      observationId: String(observed.data.observationId),
      elementId: ready.elementId,
    };
  }

  // docs/features/waits.md items 30-39: other requests of the same session during its wait.
  await run(
    "a click from the same client is answered during its wait",
    async () =>
      scenario21({
        command,
        state,
        event,
        observeReady,
        call,
        get main() {
          return suiteContext.main;
        },
        set main(value) {
          suiteContext.main = value;
        },
        target,
        condition,
        latencies,
      }),
  );

  await run("actions stay serialized and exclusive during a wait", async () =>
    scenario22({
      command,
      state,
      event,
      observeReady,
      get watcher() {
        return suiteContext.watcher;
      },
      set watcher(value) {
        suiteContext.watcher = value;
      },
      call,
      get main() {
        return suiteContext.main;
      },
      set main(value) {
        suiteContext.main = value;
      },
      target,
      condition,
      dir,
      launchFixture,
      pids,
    }),
  );

  // Reads during a wait use a separate client, so they stay independent of the waiting session.
  const cancelledTotal = async () =>
    Number(
      (await call(suiteContext.watcher, "macos_feedback")).data.waits.totals
        .cancelled ?? 0,
    );

  await run("turn_ended cancels an in-flight wait", async () =>
    scenario23({
      cancelledTotal,
      waitsIdle,
      call,
      get main() {
        return suiteContext.main;
      },
      set main(value) {
        suiteContext.main = value;
      },
      target,
      condition,
      waitRegistered,
      get watcher() {
        return suiteContext.watcher;
      },
      set watcher(value) {
        suiteContext.watcher = value;
      },
    }),
  );

  await run("MCP request cancellation ends the wait", async () =>
    scenario24({
      cancelledTotal,
      waitsIdle,
      call,
      get main() {
        return suiteContext.main;
      },
      set main(value) {
        suiteContext.main = value;
      },
      target,
      condition,
      waitRegistered,
      get watcher() {
        return suiteContext.watcher;
      },
      set watcher(value) {
        suiteContext.watcher = value;
      },
    }),
  );

  await run("client disconnect mid-wait releases everything", async () =>
    scenario25({
      connect,
      waitsIdle,
      call,
      target,
      dir,
      helperBundle,
      waitRegistered,
      get watcher() {
        return suiteContext.watcher;
      },
      set watcher(value) {
        suiteContext.watcher = value;
      },
      resourcesClear,
    }),
  );

  await run("operator per-app Stop cancels the wait", async () =>
    scenario26({
      foreground,
      call,
      get main() {
        return suiteContext.main;
      },
      set main(value) {
        suiteContext.main = value;
      },
      connect,
      waitsIdle,
      target,
      condition,
      waitRegistered,
      pressMenu,
    }),
  );

  await run("operator Pause cancels the wait", async () =>
    scenario27({
      foreground,
      connect,
      waitsIdle,
      call,
      target,
      dir,
      waitRegistered,
      pressMenu,
      get main() {
        return suiteContext.main;
      },
      set main(value) {
        suiteContext.main = value;
      },
    }),
  );

  // A test app taking the foreground fails; the user switching apps is only reported.
  cases.push({
    name: "user focus kept",
    status: "passed",
    ms: 0,
    details: {
      before: userFront,
      ...assertUserFocusKept(userFront, "waits E2E"),
    },
  });
  const final = await resourcesClear("final");
  cases.push({
    name: "final resource counts",
    status: "passed",
    ms: 0,
    details: final,
  });
}
