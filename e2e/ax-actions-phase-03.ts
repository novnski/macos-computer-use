import { captureStopGate } from "./ax-actions-capture-stop.js";
import { scenario25 } from "./ax-actions-case-25-an-observation-free-shortcut-whose-menu-item-changed-before-the-.js";
import { scenario26 } from "./ax-actions-case-26-a-batch-that-stops-after-a-dispatched-step-leaves-an-observation.js";
import {
  StopLifecycleUncertain,
  scenario27,
} from "./ax-actions-case-27-an-observation-free-shortcut-on-an-app-the-user-stopped-reads-no.js";
import { scenario28 } from "./ax-actions-case-28-after-a-window-arrangement-an-observation-free-command-waits-for.js";
import { scenario29 } from "./ax-actions-case-29-scroll-and-menu.js";
import { scenario30 } from "./ax-actions-case-30-strategy-comparison-menu-validation-without-activation.js";
import { scenario31 } from "./ax-actions-case-31-the-fixture-never-became-active-and-the-user-s-state-was-kept.js";
import { verifyDelayedLookRace } from "./ax-actions-freshness-race.js";
import { menuImage } from "./ax-actions-menu-image.js";
import { nativePublication } from "./ax-actions-publication.js";
export async function phase3(suiteContext: {
  check: typeof import("./ax-actions.js").check;
  fixtureCommand: typeof import("./ax-actions.js").fixtureCommand;
  state: typeof import("./ax-actions.js").state;
  refused: typeof import("./ax-actions.js").refused;
  app: typeof import("./ax-actions.js").app;
  invocationsSince: typeof import("./ax-actions.js").invocationsSince;
  observe: typeof import("./ax-actions.js").observe;
  find: typeof import("./ax-actions.js").find;
  call: typeof import("./ax-actions.js").call;
  callOn: typeof import("./ax-actions.js").callOn;
  connectSession: typeof import("./ax-actions.js").connectSession;
  ok: typeof import("./ax-actions.js").ok;
  ranAfter: (
    count: number,
    name: string,
  ) => Promise<{ name: string; active: boolean; keyWindow: boolean }[]>;
  foregroundAllowed: typeof import("./ax-actions.js").foregroundAllowed;
  skipped: typeof import("./ax-actions.js").skipped;
  dir: typeof import("./ax-actions.js").dir;
  root: typeof import("./ax-actions.js").root;
  socket: typeof import("./ax-actions.js").socket;
  workerApp: typeof import("./ax-actions.js").workerApp;
  until: typeof import("./ax-actions.js").until;
  focusKept: typeof import("./ax-actions.js").focusKept;
  probe: typeof import("./ax-actions.js").probe;
  fixturePid: typeof import("./ax-actions.js").fixturePid;
  statePath: typeof import("./ax-actions.js").statePath;
  menuTable: typeof import("./ax-actions.js").menuTable;
  started: typeof import("./ax-actions.js").started;
  baseline: typeof import("./ax-actions.js").baseline;
  suiteStart: typeof import("./ax-actions.js").suiteStart;
  userFront: typeof import("./ax-actions.js").userFront;
  passed: typeof import("./ax-actions.js").passed;
  checks: typeof import("./ax-actions.js").checks;
}) {
  const {
    check,
    fixtureCommand,
    state,
    refused,
    app,
    invocationsSince,
    observe,
    find,
    call,
    callOn,
    connectSession,
    ok,
    ranAfter,
    foregroundAllowed,
    skipped,
    dir,
    root,
    socket,
    workerApp,
    until,
    focusKept,
    probe,
    statePath,
    menuTable,
    started,
    userFront,
    checks,
  } = suiteContext;

  // The fixture changes the retained item as its shortcut metadata is read; the press must refuse.
  await check(
    "an observation-free shortcut whose menu item changed before the press presses nothing",
    async () =>
      scenario25({ fixtureCommand, state, refused, app, invocationsSince }),
  );
  await check(
    "a batch that stops after a dispatched step leaves an observation-free command waiting for a look",
    async () =>
      scenario26({
        observe,
        find,
        call,
        callOn,
        connectSession,
        app,
        root,
        socket,
        workerApp,
        state,
        ranAfter,
      }),
  );
  // Pause and Stop come before the app's menus are read (review of f6158fc): with the app stopped
  // from the status menu, the shortcut is refused and its menus are never validated.
  let stopLifecycleUncertain: StopLifecycleUncertain | undefined;
  await check(
    "an observation-free shortcut on an app the user stopped reads none of its menus",
    async () => {
      try {
        return await scenario27({
          foregroundAllowed,
          skipped,
          dir,
          root,
          ok,
          state,
          statePath,
          fixturePid: suiteContext.fixturePid,
          call,
          app,
          until,
          refused,
        });
      } catch (error) {
        if (error instanceof StopLifecycleUncertain)
          stopLifecycleUncertain = error;
        throw error;
      }
    },
  );
  // check() records ordinary failures and continues; an uncertain Stop/menu must end this suite.
  if (stopLifecycleUncertain) throw stopLifecycleUncertain;
  let captureStopUncertain: StopLifecycleUncertain | undefined;
  await check(
    "a stopped capture-ID pointer hold gates other sessions until a fresh look",
    async () => {
      try {
        return await captureStopGate({
          foregroundAllowed,
          skipped,
          dir,
          root,
          statePath,
          fixturePid: suiteContext.fixturePid,
          state,
          fixtureCommand,
          app,
          call,
          callOn,
          connectSession,
          find,
          ok,
          until,
        });
      } catch (error) {
        if (error instanceof StopLifecycleUncertain)
          captureStopUncertain = error;
        throw error;
      }
    },
  );
  if (captureStopUncertain) throw captureStopUncertain;
  // A window arrangement returns no observation: an observation-free command waits for a look,
  // as after an action (review of e51d009).
  await check(
    "after a window arrangement, an observation-free command waits for a look",
    async () => scenario28({ observe, ok, app, refused, state, ranAfter }),
  );
  await check(
    "a delayed old look cannot clear a later app mutation",
    async () =>
      verifyDelayedLookRace({
        root,
        socket,
        workerApp,
        dir,
        app,
        observe,
        ok,
        state,
        ranAfter,
      }),
  );
  await check(
    "an explicit observation publishes a look and raw pixels leave the gate closed",
    async () =>
      nativePublication({
        connectSession: suiteContext.connectSession,
        callOn: suiteContext.callOn,
        socket: suiteContext.socket,
        app,
        state,
        dir,
        root,
      }),
  );
  await focusKept("observation-free menu commands");
  await check(
    "position, reveal and page scrolling followed by a background menu command",
    async () => scenario29({ observe, ok, app, state, until, find }),
  );

  await focusKept("scrolling and background menu");
  // ---- Rejected validation strategies, measured from a separate AX client ----
  await check(
    "strategy comparison: menu validation without activation",
    async () =>
      scenario30({
        state,
        probe,
        get fixturePid() {
          return suiteContext.fixturePid;
        },
        set fixturePid(value) {
          suiteContext.fixturePid = value;
        },
        statePath,
        foregroundAllowed,
        menuTable,
        skipped,
      }),
  );

  await focusKept("validation strategies");
  // No later menu actions: image-output failures must not lead to replay.
  await check(
    "a background menu action returns its paired image and runs exactly once",
    async () => menuImage({ connectSession, app, state, until, dir }),
  );
  // ---- Disturbance ----
  await check(
    "the fixture never became active and the user's state was kept",
    async () =>
      scenario31({
        ok,
        state,
        started,
        get baseline() {
          return suiteContext.baseline;
        },
        set baseline(value) {
          suiteContext.baseline = value;
        },
        get suiteStart() {
          return suiteContext.suiteStart;
        },
        set suiteStart(value) {
          suiteContext.suiteStart = value;
        },
        get fixturePid() {
          return suiteContext.fixturePid;
        },
        set fixturePid(value) {
          suiteContext.fixturePid = value;
        },
        userFront,
      }),
  );
  suiteContext.passed = checks.every((item) => item.ok);
}
