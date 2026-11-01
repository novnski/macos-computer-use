// Ordered waits scenario phase 1; the entry owns cleanup and artifacts.

import assert from "node:assert/strict";
import { scenario1 } from "./waits-case-01-invalid-inputs-are-refused-before-waiting.js";
import { scenario2 } from "./waits-case-02-condition-already-true-returns-immediately.js";
import { scenario3 } from "./waits-case-03-element-appears-button-added.js";
import { scenario4 } from "./waits-case-04-returned-observation-is-valid-for-the-next-action.js";
import { scenario5 } from "./waits-case-05-element-becomes-enabled.js";
import { scenario6 } from "./waits-case-06-element-value-changes.js";
import { scenario7 } from "./waits-case-07-element-disappears-button-removed.js";
import { scenario8 } from "./waits-case-08-focused-element-changes.js";
import { scenario9 } from "./waits-case-09-element-becomes-focused.js";
import { scenario10 } from "./waits-case-10-window-created-and-closed.js";
import { scenario11 } from "./waits-case-11-sheet-created-and-closed.js";
import { scenario12 } from "./waits-case-12-app-launched-and-terminated.js";
import { scenario13 } from "./waits-case-13-file-exists-and-size-stable.js";
import { scenario14 } from "./waits-case-14-progress-notifications-during-a-long-wait.js";
import { scenario15 } from "./waits-case-15-combined-all-and-any.js";
import { scenario16 } from "./waits-case-16-timeout-is-explicit-and-bounded.js";
import { call, condition, event, helperBundle } from "./waits-support.js";

export async function phase1(suiteContext: {
  main: typeof import("./waits.js").main;
  connect: typeof import("./waits.js").connect;
  watcher: typeof import("./waits.js").watcher;
  workerPid: typeof import("./waits.js").workerPid;
  cases: typeof import("./waits.js").cases;
  pid: typeof import("./waits.js").pid;
  launchFixture: typeof import("./waits.js").launchFixture;
  state: typeof import("./waits.js").state;
  pids: typeof import("./waits.js").pids;
  run: typeof import("./waits.js").run;
  target: typeof import("./waits.js").target;
  timed: typeof import("./waits.js").timed;
  bundles: typeof import("./waits.js").bundles;
  dir: typeof import("./waits.js").dir;
  command: typeof import("./waits.js").command;
  latencies: typeof import("./waits.js").latencies;
}) {
  const {
    connect,
    cases,
    launchFixture,
    state,
    pids,
    run,
    target,
    timed,
    bundles,
    dir,
    command,
    latencies,
  } = suiteContext;

  suiteContext.main = await connect("waits-e2e");
  suiteContext.watcher = await connect("waits-e2e-watch");
  const tools = await suiteContext.main.listTools();
  const permissions = await call(suiteContext.main, "macos_permissions");
  suiteContext.workerPid = Number(permissions.data.pid);
  cases.push({
    name: "worker and permissions",
    status: permissions.data.accessibility ? "passed" : "blocked",
    ms: permissions.ms,
    details: {
      buildId: permissions.data.buildId,
      bundlePath: permissions.data.bundlePath,
      accessibility: permissions.data.accessibility,
      screenRecording: permissions.data.screenRecording,
      screenCapture: permissions.data.screenCapture,
      frontmostPid: permissions.data.frontmostPid,
    },
  });
  if (!permissions.data.accessibility)
    throw new Error(
      "Accessibility is not granted to the worker; native wait verification is blocked",
    );
  suiteContext.pid = await launchFixture(state);
  pids.push(suiteContext.pid);
  await Bun.sleep(400);

  await run("tool discovery", async () => {
    const tool = tools.tools.find((item) => item.name === "macos_wait");
    assert.ok(tool, "macos_wait missing");
    assert.equal(tool.annotations?.readOnlyHint, true);
    return { toolCount: tools.tools.length };
  });

  await run("invalid inputs are refused before waiting", async () =>
    scenario1({
      call,
      get main() {
        return suiteContext.main;
      },
      set main(value) {
        suiteContext.main = value;
      },
      condition,
      target,
    }),
  );

  await run("condition already true returns immediately", async () =>
    scenario2({
      call,
      get main() {
        return suiteContext.main;
      },
      set main(value) {
        suiteContext.main = value;
      },
      target,
      condition,
    }),
  );

  let readyObservation = "";
  let readyElement = "";
  await run("element appears (button added)", async () =>
    scenario3({
      timed,
      target,
      condition,
      get readyObservation() {
        return readyObservation;
      },
      set readyObservation(value) {
        readyObservation = value;
      },
      get readyElement() {
        return readyElement;
      },
      set readyElement(value) {
        readyElement = value;
      },
    }),
  );

  await run("returned observation is valid for the next action", async () =>
    scenario4({
      call,
      get main() {
        return suiteContext.main;
      },
      set main(value) {
        suiteContext.main = value;
      },
      get readyObservation() {
        return readyObservation;
      },
      set readyObservation(value) {
        readyObservation = value;
      },
      get readyElement() {
        return readyElement;
      },
      set readyElement(value) {
        readyElement = value;
      },
      event,
      state,
    }),
  );

  await run("element becomes enabled", async () =>
    scenario5({ timed, target, condition }),
  );

  await run("element value changes", async () =>
    scenario6({ timed, target, condition }),
  );

  await run("element disappears (button removed)", async () =>
    scenario7({ timed, target, condition }),
  );

  await run("focused element changes", async () =>
    scenario8({ timed, target, condition }),
  );

  await run("element becomes focused", async () =>
    scenario9({ timed, target, condition }),
  );

  await run("window created and closed", async () =>
    scenario10({ timed, target, condition }),
  );

  await run("sheet created and closed", async () =>
    scenario11({ timed, target, condition }),
  );

  await run("app launched and terminated", async () =>
    scenario12({ timed, bundles, condition, helperBundle, pids }),
  );

  await run("file exists and size stable", async () =>
    scenario13({
      dir,
      timed,
      condition,
      command,
      state,
      call,
      get main() {
        return suiteContext.main;
      },
      set main(value) {
        suiteContext.main = value;
      },
      event,
      latencies,
    }),
  );

  // docs/features/protocol.md, items 1–4: progress only when asked, nothing in the first second,
  // then at most one per second, strictly increasing, total = the wait's timeout in seconds.
  await run("progress notifications during a long wait", async () =>
    scenario14({
      dir,
      get main() {
        return suiteContext.main;
      },
      set main(value) {
        suiteContext.main = value;
      },
      condition,
    }),
  );

  await run("combined all and any", async () =>
    scenario15({
      dir,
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
      event,
    }),
  );

  await run("timeout is explicit and bounded", async () =>
    scenario16({
      call,
      get main() {
        return suiteContext.main;
      },
      set main(value) {
        suiteContext.main = value;
      },
      target,
      condition,
    }),
  );
}
