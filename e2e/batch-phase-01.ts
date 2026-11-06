// Ordered batch scenario phase 1; the entry owns cleanup and artifacts.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { scenario1 } from "./batch-case-01-success-path-every-step-type-mid-batch-capture-and-final-capture.js";
import { scenario2 } from "./batch-case-02-invalid-step-refuses-the-whole-batch-before-anything-runs.js";
import { scenario3 } from "./batch-case-03-stop-at-the-first-failure-later-steps-not-executed.js";
import { scenario4 } from "./batch-case-04-stale-targets-vanished-element-moved-element-resized-window.js";
import { scenario5 } from "./batch-case-05-coordinates-mapped-from-a-mid-batch-capture.js";
import { scenario6 } from "./batch-case-06-effects-changed-no-visible-change-and-unknown-single-tools.js";
import { scenario7 } from "./batch-case-07-steps-run-the-single-tools-native-action-checks.js";
import { scenario8 } from "./batch-case-08-single-actions-return-the-next-observation.js";
import { scenario9 } from "./batch-case-09-a-trailing-newline-in-a-one-line-field-presses-return.js";
import { scenario10 } from "./batch-case-10-an-ax-press-the-app-answers-late-is-reported.js";
import { scenario11 } from "./batch-case-11-a-press-that-opens-a-dialog-and-answers-late.js";
import { scenario12 } from "./batch-case-12-a-refusal-that-sent-nothing-keeps-its-observation.js";
import { verifyLateActivity } from "./batch-late-activity.js";
import type { FixtureState } from "./batch-support.js";
import {
  center,
  countLabel,
  decodePng,
  element,
  events,
  eventually,
  magentaBox,
  ok,
} from "./batch-support.js";

export async function phase1(suiteContext: {
  root: typeof import("./batch.js").root;
  env: typeof import("./batch.js").env;
  client: typeof import("./batch.js").client;
  connect: typeof import("./batch.js").connect;
  call: typeof import("./batch.js").call;
  cases: typeof import("./batch.js").cases;
  bundle: typeof import("./batch.js").bundle;
  state: typeof import("./batch.js").state;
  dir: typeof import("./batch.js").dir;
  readState: typeof import("./batch.js").readState;
  pid: typeof import("./batch.js").pid;
  run: typeof import("./batch.js").run;
  reset: typeof import("./batch.js").reset;
  observe: typeof import("./batch.js").observe;
  app: typeof import("./batch.js").app;
  writeImage: typeof import("./batch.js").writeImage;
  command: typeof import("./batch.js").command;
}) {
  const {
    root,
    env,
    connect,
    call,
    cases,
    bundle,
    state,
    dir,
    readState,
    run,
    reset,
    observe,
    app,
    writeImage,
    command,
  } = suiteContext;

  suiteContext.client = await connect("batch-e2e");
  const tools = await suiteContext.client.listTools();
  const permissions = await call("macos_permissions");
  cases.push({
    name: "worker and permissions",
    status:
      permissions.data.accessibility && permissions.data.screenRecording
        ? "passed"
        : "blocked",
    ms: permissions.ms,
    details: {
      buildId: permissions.data.buildId,
      accessibility: permissions.data.accessibility,
      screenRecording: permissions.data.screenRecording,
      batchTool: tools.tools.some((tool) => tool.name === "macos_batch"),
    },
  });
  assert.ok(permissions.data.accessibility, "Accessibility is required");
  execFileSync("open", ["-g", "-n", bundle, "--args", state]);
  const launched = await eventually(
    () => readState().catch(() => ({ pid: 0 }) as FixtureState),
    (value) => value.pid > 0,
    "fixture launch",
    10000,
  );
  suiteContext.pid = launched.pid;
  await Bun.sleep(500);

  await run(
    "success path: every step type, mid-batch capture and final capture",
    async () =>
      scenario1({
        reset,
        readState,
        observe,
        element,
        countLabel,
        call,
        app,
        center,
        ok,
        writeImage,
        events,
        eventually,
      }),
  );

  await run(
    "invalid step refuses the whole batch before anything runs",
    async () =>
      scenario2({ reset, readState, observe, element, call, app, ok }),
  );

  await run("stop at the first failure; later steps not executed", async () =>
    scenario3({ reset, readState, observe, element, call, app }),
  );

  await run(
    "stale targets: vanished element, moved element, resized window",
    async () =>
      scenario4({
        reset,
        observe,
        element,
        call,
        app,
        readState,
        events,
        center,
      }),
  );

  await run("coordinates mapped from a mid-batch capture", async () =>
    scenario5({
      reset,
      observe,
      element,
      call,
      app,
      ok,
      writeImage,
      decodePng,
      magentaBox,
      center,
      eventually,
      readState,
      events,
    }),
  );

  await run(
    "effects: changed, no_visible_change and unknown (single tools)",
    async () =>
      scenario6({ reset, readState, observe, call, element, ok, eventually }),
  );

  // docs/features/batch.md items 36-41: the single tools' pre-act checks in steps.
  await run("steps run the single tools' native-action checks", async () =>
    scenario7({
      readState,
      reset,
      observe,
      call,
      app,
      ok,
      element,
      command,
      eventually,
      dir,
    }),
  );

  // docs/features/tool-loop.md, section 1: each single action returns the next observation.
  await run("single actions return the next observation", async () =>
    scenario8({
      reset,
      readState,
      observe,
      element,
      call,
      ok,
      eventually,
      events,
      command,
    }),
  );

  // A trailing newline into a one-line field is Return, not text (docs/features/tool-loop.md).
  await run("a trailing newline in a one-line field presses Return", async () =>
    scenario9({ reset, observe, call, ok, eventually, readState, events, dir }),
  );
  await run("a trailing CRLF in a one-line field posts one Return", async () =>
    scenario9(
      { reset, observe, call, ok, eventually, readState, events, dir },
      { value: "Ada Lovelace", terminator: "\r\n", label: "crlf" },
    ),
  );
  await run("a trailing CR in a one-line field posts one Return", async () =>
    scenario9(
      { reset, observe, call, ok, eventually, readState, events, dir },
      { value: "Katherine Johnson", terminator: "\r", label: "cr" },
    ),
  );

  // An AXPress the app answers late (-25204) is reported with its effect, not refused.
  await run("an AX press the app answers late is reported", async () =>
    scenario10({
      reset,
      observe,
      call,
      element,
      ok,
      eventually,
      readState,
      events,
      app,
      dir,
    }),
  );

  // A press the app answers late because it opened a dialog (Script Editor's Run, 8887a199): the
  // single tool returns a fresh observation listing the dialog; a batch reports the step as
  // unconfirmed and stops, with its final capture (docs/features/tool-loop.md, section 12d).
  await run("a press that opens a dialog and answers late", async () =>
    scenario11({
      reset,
      observe,
      call,
      element,
      ok,
      eventually,
      readState,
      events,
      app,
      dir,
    }),
  );

  // Refusals that sent nothing leave their observation valid (round 3, 92ee67c9 and 2c38b942;
  // section 12a); a slider takes a number and steps when its value is not settable (12h).
  await run("a refusal that sent nothing keeps its observation", async () =>
    scenario12({ reset, readState, observe, call, element, ok, eventually }),
  );
  await run(
    "late AX Activity and telemetry preserve unknown outcomes",
    async () => verifyLateActivity({ root, env, dir, readState, reset }),
  );
}
