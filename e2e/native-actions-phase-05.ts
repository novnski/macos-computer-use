import assert from "node:assert/strict";
import { type BackgroundApp, foregroundSkipReason } from "./focus-guard.js";
import { scenario39 } from "./native-actions-case-39-a-capture-that-fails-after-the-action-leaves-the-action-dispatch.js";
import { scenario40 } from "./native-actions-case-40-an-app-that-quits-during-a-click-is-reported-as-terminated.js";
import { scenario41 } from "./native-actions-case-41-quit-with-unsaved-changes-reports-the-save-prompt-and-forces-not.js";
import { scenario42 } from "./native-actions-case-42-quit-refuses-system-ui-and-the-worker-itself.js";
import { scenario43 } from "./native-actions-case-43-cua-typetext-options-drag-path-hover-and-contextmenu.js";
import { scenario44 } from "./native-actions-case-44-the-user-s-foreground-and-pointer-are-untouched.js";
export async function phase5(suiteContext: {
  check: typeof import("./native-actions.js").check;
  quitInstance: (which: "quit-clean" | "quit-dirty") => Promise<BackgroundApp>;
  calls: typeof import("./native-actions.js").calls;
  observe: typeof import("./native-actions.js").observe;
  ok: typeof import("./native-actions.js").ok;
  center: typeof import("./native-actions.js").center;
  find: typeof import("./native-actions.js").find;
  call: typeof import("./native-actions.js").call;
  refused: typeof import("./native-actions.js").refused;
  state: typeof import("./native-actions.js").state;
  extraApps: typeof import("./native-actions.js").extraApps;
  workerPid: typeof import("./native-actions.js").workerPid;
  unverified: typeof import("./native-actions.js").unverified;
  focusKept: typeof import("./native-actions.js").focusKept;
  fixtureCommand: typeof import("./native-actions.js").fixtureCommand;
  app: typeof import("./native-actions.js").app;
  probeText: typeof import("./native-actions.js").probeText;
  client: typeof import("./native-actions.js").client;
  started: typeof import("./native-actions.js").started;
  baseline: typeof import("./native-actions.js").baseline;
  userFront: typeof import("./native-actions.js").userFront;
  fixture: typeof import("./native-actions.js").fixture;
  domainState: typeof import("./native-actions.js").domainState;
  userPrior: Record<string, unknown>;
  passed: typeof import("./native-actions.js").passed;
  checks: typeof import("./native-actions.js").checks;
}) {
  const {
    check,
    quitInstance,
    calls,
    observe,
    ok,
    center,
    find,
    call,
    refused,
    state,
    extraApps,
    workerPid,
    unverified,
    focusKept,
    fixtureCommand,
    app,
    probeText,
    client,
    started,
    userFront,
    domainState,
    userPrior,
    checks,
  } = suiteContext;

  await check(
    "a capture that fails after the action leaves the action dispatched",
    async () => scenario39({ quitInstance, observe, ok, calls }),
  );
  // An app that quits in the middle of a click is reported as gone, never as a broken input
  // monitor (smoke-2 2c38b942: "Restore Accessibility access").
  await check(
    "an app that quits during a click is reported as terminated",
    async () => scenario40({ quitInstance, observe, center, find, call }),
  );
  await check(
    "quit with unsaved changes reports the save prompt and forces nothing",
    async () => scenario41({ quitInstance, refused, state }),
  );
  await check("force: true quits the app with the save prompt", async () => {
    const instance = extraApps.at(-1);
    assert.ok(instance);
    const data = await ok("macos_quit_app", {
      app: String(instance.pid),
      force: true,
    });
    assert.equal(data.status, "terminated");
    assert.equal(data.forced, true);
    // The process table decides, not the reply. AppKit can mark a process terminated just before
    // launchd reaps it, so the first alive sighting is expected to clear within a short bound.
    const reported = Date.now();
    const alive = () => {
      try {
        process.kill(instance.pid, 0);
        return true;
      } catch {
        return false;
      }
    };
    while (alive()) {
      assert.ok(
        Date.now() - reported < 2000,
        "reported terminated, process still alive",
      );
      await Bun.sleep(25);
    }
    return { ...data, exitConfirmedAfterMs: Date.now() - reported };
  });
  await check("quit refuses system UI and the worker itself", async () =>
    scenario42({ refused, workerPid }),
  );
  unverified.push(
    `quitting the frontmost app (app_is_frontmost): ${foregroundSkipReason}`,
  );
  await focusKept("quit");

  // ---- 9. cua bindings ----
  await check(
    "cua typeText options, drag path, hover and contextMenu",
    async () => scenario43({ fixtureCommand, app, probeText, client }),
  );

  // ---- 10. The user's foreground and pointer ----
  await check("the user's foreground and pointer are untouched", async () =>
    scenario44({
      ok,
      started,
      get baseline() {
        return suiteContext.baseline;
      },
      set baseline(value) {
        suiteContext.baseline = value;
      },
      state,
      userFront,
      get fixture() {
        return suiteContext.fixture;
      },
      set fixture(value) {
        suiteContext.fixture = value;
      },
      domainState,
      userPrior,
    }),
  );
  suiteContext.passed = checks.every((item) => item.ok);
}
