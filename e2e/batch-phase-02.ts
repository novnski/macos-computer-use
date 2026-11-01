// Ordered batch scenario phase 2; the entry owns cleanup and artifacts.

import { batchCaptureFreshness } from "./batch-capture-freshness.js";
import { scenario13 } from "./batch-case-13-stale-ids-name-what-replaced-them.js";
import { scenario14 } from "./batch-case-14-expectations-met-unmet-and-timeout.js";
import { scenario15 } from "./batch-case-15-progress-notifications-report-batch-steps.js";
import { scenario16 } from "./batch-case-16-external-input-interrupts-a-batch.js";
import { scenario17 } from "./batch-case-17-mcp-cancellation-stops-a-running-batch.js";
import { scenario18 } from "./batch-case-18-a-batch-cancelled-while-queued-never-starts.js";
import { scenario19 } from "./batch-case-19-gateway-cancelling-a-running-batch-stops-it.js";
import { scenario20 } from "./batch-case-20-stop-from-the-menu-during-a-batch.js";
import { scenario21 } from "./batch-case-21-wall-time-one-batch-versus-the-same-steps-as-single-calls.js";
import { scenario22 } from "./batch-case-22-a-target-resized-in-place-is-still-pressed.js";
import { scenario23 } from "./batch-case-23-observing-an-app-between-windows-waits-for-one.js";
import { scenario24 } from "./batch-case-24-js-getpixel-reads-the-latest-screenshot-s-pixels.js";
import { scenario25 } from "./batch-case-25-a-qt-app-s-no-effect-click-names-the-next-route.js";
import { captureContentIndices } from "./batch-content-indices.js";
import {
  actionImageNoop,
  actionImageOutputFailure,
  actionImageSuccess,
} from "./batch-js-action-image.js";
import { actionImageEviction } from "./batch-js-action-image-eviction.js";
import { constructorImageSafety } from "./batch-js-constructor-image.js";
import { noopOutputFailure } from "./batch-js-noop-output-failure.js";
import { prototypeImageSafety } from "./batch-js-prototype-image.js";
import { rawBatchImage } from "./batch-js-raw-batch-image.js";
import { batchOriginalGeneration } from "./batch-original-generation.js";
import { batchResizeSafety } from "./batch-resize-safety.js";
import {
  bundleId,
  cancelWaitMs,
  center,
  countLabel,
  decodePng,
  element,
  events,
  eventually,
  magentaBox,
  nextStepMs,
  ok,
} from "./batch-support.js";
import { terminalHealthyCapScenarios } from "./batch-terminal-healthy-cap.js";
import { assertUserFocusKept } from "./focus-guard.js";

export async function phase2(suiteContext: {
  run: typeof import("./batch.js").run;
  reset: typeof import("./batch.js").reset;
  readState: typeof import("./batch.js").readState;
  observe: typeof import("./batch.js").observe;
  windowShot: typeof import("./batch.js").windowShot;
  call: typeof import("./batch.js").call;
  connect: typeof import("./batch.js").connect;
  app: typeof import("./batch.js").app;
  client: typeof import("./batch.js").client;
  injector: typeof import("./batch.js").injector;
  pid: typeof import("./batch.js").pid;
  dir: typeof import("./batch.js").dir;
  bundle: typeof import("./batch.js").bundle;
  env: typeof import("./batch.js").env;
  root: typeof import("./batch.js").root;
  menuTool: typeof import("./batch.js").menuTool;
  timings: typeof import("./batch.js").timings;
  command: typeof import("./batch.js").command;
  cases: typeof import("./batch.js").cases;
  userFront: typeof import("./batch.js").userFront;
  outcome: typeof import("./batch.js").outcome;
  only: typeof import("./batch.js").only;
}) {
  const {
    run,
    reset,
    readState,
    observe,
    windowShot,
    call,
    connect,
    app,
    injector,
    dir,
    bundle,
    env,
    root,
    menuTool,
    timings,
    command,
    cases,
    userFront,
    only,
  } = suiteContext;

  // A stale ID's refusal names what replaced it (305d182d: a captureId sent after another action
  // returned the next observation; section 12b), and a captureId refusal converts points (12c).
  await run("stale IDs name what replaced them", async () =>
    scenario13({
      reset,
      readState,
      observe,
      element,
      windowShot,
      call,
      connect,
      dir,
      ok,
      center,
      eventually,
    }),
  );

  await run("expectations: met, unmet and timeout", async () =>
    scenario14({
      reset,
      readState,
      observe,
      call,
      element,
      countLabel,
      ok,
      eventually,
      app,
      dir,
    }),
  );

  // docs/features/protocol.md, items 2–4 and 7: the worker's step lines become progress with
  // total = steps, bounded in rate.
  await run("progress notifications report batch steps", async () =>
    scenario15({
      reset,
      readState,
      observe,
      element,
      get client() {
        return suiteContext.client;
      },
      set client(value) {
        suiteContext.client = value;
      },
      app,
    }),
  );

  await run("external input interrupts a batch", async () =>
    scenario16({
      reset,
      readState,
      observe,
      element,
      call,
      app,
      eventually,
      injector,
      get pid() {
        return suiteContext.pid;
      },
      set pid(value) {
        suiteContext.pid = value;
      },
    }),
  );

  await run("MCP cancellation stops a running batch", async () =>
    scenario17({
      reset,
      readState,
      observe,
      element,
      call,
      app,
      cancelWaitMs,
      eventually,
      nextStepMs,
    }),
  );

  await run("a batch cancelled while queued never starts", async () =>
    scenario18({
      reset,
      readState,
      dir,
      bundle,
      eventually,
      call,
      ok,
      observe,
      element,
      app,
    }),
  );

  await run("gateway: cancelling a running batch stops it", async () =>
    scenario19({
      reset,
      readState,
      env,
      root,
      app,
      element,
      cancelWaitMs,
      eventually,
      nextStepMs,
    }),
  );

  await run(
    "multi-capture content indexes survive resource and gateway file output",
    async () => captureContentIndices({ root, env, app }),
  );

  await batchCaptureFreshness({
    run,
    reset,
    readState,
    observe,
    call,
    app,
    dir,
  });
  await batchOriginalGeneration({
    run,
    call,
    client: suiteContext.client,
    root,
    env,
    dir,
    app,
  });

  await terminalHealthyCapScenarios({
    run,
    reset,
    readState,
    observe,
    call,
    app,
    dir,
  });

  await run("Stop from the menu during a batch", async () =>
    scenario20({
      reset,
      readState,
      observe,
      element,
      call,
      app,
      eventually,
      menuTool,
    }),
  );

  await run(
    "wall time: changed-only batch versus the same single calls (default settle)",
    async () =>
      scenario21({
        element,
        reset,
        observe,
        readState,
        eventually,
        call,
        ok,
        app,
        timings,
      }),
  );

  await run("a target resized in place is still pressed", async () =>
    scenario22({
      reset,
      observe,
      element,
      command,
      eventually,
      readState,
      events,
      call,
      app,
      ok,
    }),
  );

  const resizedCase = cases.at(-1);
  if (resizedCase?.status === "failed" || resizedCase?.status === "blocked") {
    cases.push({
      name: "batch resize safety fixture",
      status: "skipped",
      ms: 0,
      details: {
        reason: "earlier resize action failed; no later fixture input",
      },
    });
  } else {
    await batchResizeSafety({
      run,
      root,
      dir,
      env,
      client: suiteContext.client,
    });
  }

  await run("observing an app between windows waits for one", async () =>
    scenario23({
      reset,
      command,
      eventually,
      readState,
      events,
      call,
      app,
      ok,
      dir,
      env,
      decodePng,
      magentaBox,
    }),
  );

  await run("js: getPixel reads the latest screenshot's pixels", async () =>
    scenario24({ reset, dir, call, bundleId, ok, decodePng, magentaBox }),
  );

  // Stop before further fixture actions if a post-dispatch image check fails. An uncertain
  // action or output failure must never be replayed.
  await run(
    "js: action and batch images preserve authority and failure guidance",
    async () => {
      const context = {
        reset,
        dir,
        call,
        app,
        bundleId,
        ok,
        decodePng,
        magentaBox,
        readState,
        eventually,
        events,
      };
      const success = await actionImageSuccess(context);
      const noop = await actionImageNoop(context);
      const noopFailure = await noopOutputFailure(context);
      const failure = await actionImageOutputFailure(context);
      const rawBatch = await rawBatchImage(context);
      const prototype = await prototypeImageSafety(context);
      const constructorSafety = await constructorImageSafety(context);
      const eviction = await actionImageEviction(context);
      return {
        success,
        noop,
        noopFailure,
        failure,
        rawBatch,
        prototype,
        constructorSafety,
        eviction,
      };
    },
  );
  const imageCase = cases.at(-1);
  if (imageCase?.status === "failed" || imageCase?.status === "blocked") {
    cases.push({
      name: "a Qt app's no-effect click names the next route",
      status: "skipped",
      ms: 0,
      details: {
        reason: "earlier action-image case failed; no later fixture actions",
      },
    });
  } else {
    // Last: the worker remembers a Qt app for the life of its process.
    await run("a Qt app's no-effect click names the next route", async () =>
      scenario25({
        reset,
        dir,
        command,
        eventually,
        readState,
        events,
        observe,
        element,
        center,
        call,
        ok,
      }),
    );
  }

  // A test app taking the foreground fails; the user switching apps is only reported.
  cases.push({
    name: "user focus kept",
    status: "passed",
    ms: 0,
    details: {
      before: userFront,
      ...assertUserFocusKept(userFront, "batch E2E"),
    },
  });
  suiteContext.outcome = cases.some((item) => item.status === "failed")
    ? "failed"
    : cases.some((item) => item.status === "blocked")
      ? "passed_with_blocked"
      : only
        ? "partial"
        : "passed";
}
