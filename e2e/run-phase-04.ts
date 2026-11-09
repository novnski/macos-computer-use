import assert from "node:assert/strict";
import { resolve } from "node:path";
import {
  assertUserFocusKept,
  foregroundSkipReason,
  foregroundTests,
  frontmostApp,
} from "./focus-guard.js";
import type { Observation } from "./run.js";
import { expectActivationRefused } from "./run-activation-policy.js";
export async function phase4(suiteContext: {
  daemonRun: typeof import("./run.js").daemonRun;
  steps: typeof import("./run.js").steps;
  daemonCovers: typeof import("./run.js").daemonCovers;
  directory: typeof import("./run.js").directory;
  companion: typeof import("./run.js").companion;
  fixtureBundle: typeof import("./run.js").fixtureBundle;
  root: typeof import("./run.js").root;
  eventually: typeof import("./run.js").eventually;
  fixture: typeof import("./run.js").fixture;
  call: typeof import("./run.js").call;
  element: typeof import("./run.js").element;
  fixtureState: typeof import("./run.js").fixtureState;
  restoreApp: typeof import("./run.js").restoreApp;
  userFront: typeof import("./run.js").userFront;
  outcome: typeof import("./run.js").outcome;
}) {
  const {
    daemonRun,
    steps,
    daemonCovers,
    directory,
    fixtureBundle,
    root,
    eventually,
    call,
    element,
    fixtureState,
    userFront,
  } = suiteContext;

  // The user works in a full-screen app on its own Space; the fixture stays on the desktop Space.
  if (!foregroundTests || !daemonRun)
    steps.push({
      fullScreenSpace: foregroundTests ? daemonCovers : foregroundSkipReason,
    });
  else if (process.env.MACOS_COMPUTER_USE_E2E_SKIP_SPACES !== "1") {
    const companionState = resolve(directory, "companion-state.json");
    suiteContext.companion = Bun.spawn(
      [`${fixtureBundle}/MacOS/macos-computer-use-fixture`, companionState],
      { cwd: root, stdout: "ignore", stderr: "pipe" },
    );
    await eventually(
      async () =>
        (await Bun.file(companionState).exists())
          ? await Bun.file(companionState).json()
          : {},
      (value) => typeof value.pid === "number",
      "full-screen companion started",
    );
    await Bun.write(`${companionState}.cmd`, "activate\nfullscreen");
    const target = String(suiteContext.fixture?.pid);
    // The full-screen Space is shown once the fixture's desktop window is off screen.
    await eventually(
      async () =>
        (await call("macos_observe", { app: target }))
          .data as unknown as Observation,
      (value) =>
        value.windows.length > 0 &&
        value.windows.every((window) => window.onScreen === false),
      "the companion's full-screen Space is shown",
    );
    const offSpace = (await call("macos_observe", { app: target }))
      .data as unknown as Observation;
    assert.ok(offSpace.windows.length > 0, "off-Space window is listed");
    const offCapture = await call("macos_screenshot", {
      app: target,
      windowId: offSpace.windows[0].windowId,
    });
    assert.ok(
      offCapture.result.content.some((item) => item.type === "image"),
      "off-Space window is captured",
    );
    const captureText = offCapture.result.content.find(
      (item) => item.type === "text",
    );
    assert.ok(
      captureText?.type === "text",
      "off-Space capture metadata is returned",
    );
    const captureMetadata = JSON.parse(captureText.text) as {
      data: { windowId: number };
    };
    assert.equal(
      captureMetadata.data.windowId,
      offSpace.windows[0].windowId,
      "off-Space capture keeps the exact selected window ID",
    );
    const offButton = element(
      offSpace,
      (item) => item.role === "AXButton" && item.title === "Increment",
      "off-Space increment button",
    );
    assert.ok(offButton.bounds);
    const clicksBefore = Number((await fixtureState()).clicks);
    // Paired capture replaces the earlier observation family. Keep that refusal explicit.
    await call(
      "macos_click",
      {
        observationId: offSpace.observationId,
        x: offButton.bounds.x + offButton.bounds.width / 2,
        y: offButton.bounds.y + offButton.bounds.height / 2,
      },
      "stale_observation",
    );
    assert.equal(Number((await fixtureState()).clicks), clicksBefore);
    const currentOffSpace = (await call("macos_observe", { app: target }))
      .data as unknown as Observation;
    assert.ok(
      currentOffSpace.windows.some(
        (window) =>
          window.windowId === offSpace.windows[0].windowId &&
          window.onScreen === false,
      ),
      "the fresh observation still names the off-Space window",
    );
    const currentButton = element(
      currentOffSpace,
      (item) => item.role === "AXButton" && item.title === "Increment",
      "current off-Space increment button",
    );
    assert.ok(currentButton.bounds);
    await call("macos_click", {
      observationId: currentOffSpace.observationId,
      x: currentButton.bounds.x + currentButton.bounds.width / 2,
      y: currentButton.bounds.y + currentButton.bounds.height / 2,
    });
    await eventually(
      fixtureState,
      (value) => Number(value.clicks) === clicksBefore + 1,
      "coordinate click reaches the off-Space window",
    );
    const companionFront = (await call("macos_permissions")).data;
    assert.equal(
      companionFront.frontmostPid,
      suiteContext.companion.pid,
      "full-screen app keeps the foreground",
    );
    await Bun.write(`${companionState}.cmd`, "fullscreen");
    // Back on the desktop Space once the fixture's window is on screen again.
    await eventually(
      async () =>
        (await call("macos_observe", { app: target }))
          .data as unknown as Observation,
      (value) => value.windows.some((window) => window.onScreen === true),
      "the companion left full screen",
    );
    suiteContext.companion.kill();
    await suiteContext.companion.exited;
    suiteContext.companion = undefined;
  }
  const finalFixture = await fixtureState();
  steps.push({ fixtureVerification: finalFixture });
  assert.equal(
    finalFixture.attemptedBeeps,
    0,
    "input must not trigger an AppKit alert beep",
  );
  // Foreground steps activated the fixture on purpose: hand the user's app the foreground back
  // before checking that no test app kept it.
  if (foregroundTests && daemonRun && suiteContext.restoreApp) {
    await call("macos_activate_app", { app: suiteContext.restoreApp });
    await eventually(
      async () => frontmostApp(),
      (front) => front.bundleId === suiteContext.restoreApp,
      "user app restored after foreground steps",
    ).catch(() => {});
  } else if (foregroundTests && suiteContext.restoreApp) {
    steps.push({
      activationRefusal: await expectActivationRefused(
        call,
        steps,
        suiteContext.restoreApp,
      ),
    });
  }
  steps.push({ userFocus: assertUserFocusKept(userFront, "native E2E") });
  suiteContext.outcome = "passed";
}
