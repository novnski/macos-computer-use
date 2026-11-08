import assert from "node:assert/strict";
import { resolve } from "node:path";
import { foregroundSkipReason, foregroundTests } from "./focus-guard.js";
import { assertPrivateForegroundPolicy } from "./foreground-policy-file.js";
import type { Observation } from "./run.js";
export async function phase3(suiteContext: {
  daemonRun: typeof import("./run.js").daemonRun;
  steps: typeof import("./run.js").steps;
  daemonCovers: typeof import("./run.js").daemonCovers;
  call: typeof import("./run.js").call;
  app: typeof import("./run.js").app;
  eventually: typeof import("./run.js").eventually;
  fixture: typeof import("./run.js").fixture;
  fixtureState: typeof import("./run.js").fixtureState;
  verifySecureKeys: () => Promise<void>;
  state: Observation;
  observe: typeof import("./run.js").observe;
  element: typeof import("./run.js").element;
  clipboardText: typeof import("./run.js").clipboardText;
  fixtureCommand: typeof import("./run.js").fixtureCommand;
  scrollDirections: typeof import("./run.js").scrollDirections;
  directory: typeof import("./run.js").directory;
  permissions: Record<string, unknown>;
}) {
  const {
    daemonRun,
    steps,
    daemonCovers,
    call,
    app,
    eventually,
    fixtureState,
    verifySecureKeys,
    observe,
    element,
    clipboardText,
    fixtureCommand,
    scrollDirections,
    directory,
    permissions,
  } = suiteContext;

  if (!foregroundTests || !daemonRun)
    steps.push({
      foregroundSteps: foregroundTests ? daemonCovers : foregroundSkipReason,
    });
  else {
    assertPrivateForegroundPolicy((await call("macos_permissions")).data);
    await call("macos_activate_app", { app });
    await eventually(
      async () => (await call("macos_permissions")).data,
      (value) => value.frontmostPid === suiteContext.fixture?.pid,
      "actual foreground activation",
    );
    await eventually(
      fixtureState,
      (value) => value.frontmost === true,
      "fixture foreground",
    );
    await verifySecureKeys();
    suiteContext.state = await observe();
    const edit = element(
      suiteContext.state,
      (item) => item.role === "AXTextField",
      "text field",
    );
    assert.ok(edit.bounds);
    await call("macos_click", {
      observationId: suiteContext.state.observationId,
      x: edit.bounds.x + edit.bounds.width / 2,
      y: edit.bounds.y + edit.bounds.height / 2,
    });
    suiteContext.state = await observe();
    await call("macos_press_key", {
      observationId: suiteContext.state.observationId,
      key: "cmd+a",
    });
    suiteContext.state = await observe();
    await call("macos_type_text", {
      observationId: suiteContext.state.observationId,
      text: "Typed through MCP ✓",
    });
    suiteContext.state = await eventually(
      observe,
      (s) =>
        s.elements.some(
          (item) =>
            item.role === "AXTextField" && item.value === "Typed through MCP ✓",
        ),
      "typed text readback",
    );
    await call("js", {
      code: `var app = await cua.getApp(${JSON.stringify(app)});`,
    });
    const persistent = await call("js", {
      code: "nodeRepl.write(typeof app);",
    });
    assert.ok(
      persistent.result.content.some(
        (item) => item.type === "text" && item.text === "object",
      ),
      "persistent cua app binding",
    );
    // Rust tree lines carry a snapshot-qualified ref after the index: "[4] @<snapshot>:r5 AXTextField".
    await call("js", {
      code: String.raw`var tree = await app.getAXState({emit:false,disableDiffing:true}); var fieldIndex = Number(tree.match(/\[(\d+)\] (?:@\S+ )?AXTextField/)[1]); await app.selectText(fieldIndex,"Typed through MCP ✓"); await app.typeText("Unicode 123456789012😀 boundary"); await app.getAXState();`,
    });
    suiteContext.state = await eventually(
      observe,
      (s) =>
        s.elements.some(
          (item) =>
            item.role === "AXTextField" &&
            item.value === "Unicode 123456789012😀 boundary",
        ),
      "JS selection and surrogate-safe typing",
    );
    await call("js", { code: 'await app.pressKey("super+a");' });
    await call("js", {
      // A successor does not survive its cell; a later cell reads before acting
      // (docs/features/rust-javascript.md).
      code: 'await app.getAXState({emit:false}); await app.paste("Pasted through compatible cua"); await app.getAXState();',
    });
    suiteContext.state = await eventually(
      observe,
      (s) =>
        s.elements.some(
          (item) =>
            item.role === "AXTextField" &&
            item.value === "Pasted through compatible cua",
        ),
      "JS paste readback",
    );
    // Formatted paste in front keeps its styles, restores the clipboard, and still works after the
    // background input above (synthetic activation once broke the app's own shortcuts).
    const clipboardBefore = await clipboardText();
    await fixtureCommand("focusrich");
    await Bun.sleep(300);
    await call("js", {
      code: 'await app.getAXState({emit:false}); await app.paste("**E2E bold** text", {format:"md"});',
    });
    await eventually(
      fixtureState,
      (value) =>
        String(value.richText).includes("E2E bold") &&
        value.richHasBold === true,
      "foreground formatted paste keeps bold",
    );
    assert.equal(await clipboardText(), clipboardBefore, "clipboard restored");
    assert.equal(
      (await call("macos_permissions")).data.modifierFlags,
      0,
      "no synthetic modifier left latched in the session",
    );
    const imageInfo = await call("js", {
      code: "var shot = await app.getScreenshot({emit:false}); nodeRepl.write(JSON.stringify({width:Buffer.from(shot).readUInt32BE(16),height:Buffer.from(shot).readUInt32BE(20)}));",
    });
    const imageText = imageInfo.result.content.find(
      // App reads now prepend an untrusted-data notice; the cell's JSON is its own item.
      (item) => item.type === "text" && item.text.startsWith("{"),
    );
    assert.ok(imageText?.type === "text");
    const dimensions = JSON.parse(imageText.text) as {
      width: number;
      height: number;
    };
    const currentWindow = (
      suiteContext.state.windows[0] as unknown as {
        bounds: { X: number; Y: number; Width: number; Height: number };
      }
    ).bounds;
    const increment = element(
      suiteContext.state,
      (item) => item.role === "AXButton" && item.title === "Increment",
      "increment button",
    );
    assert.ok(increment.bounds);
    const pixelX =
      ((increment.bounds.x + increment.bounds.width / 2 - currentWindow.X) *
        dimensions.width) /
      currentWindow.Width;
    const pixelY =
      ((increment.bounds.y + increment.bounds.height / 2 - currentWindow.Y) *
        dimensions.height) /
      currentWindow.Height;
    // Background steps above press Increment too; count from here.
    const clicksBefore = Number((await fixtureState()).clicks);
    await call("js", {
      code: `await app.click([${pixelX},${pixelY}],{durationMs:120}); await app.getAXState();`,
    });
    await eventually(
      fixtureState,
      (value) => Number(value.clicks) === clicksBefore + 1,
      "screenshot-coordinate timed click",
    );
    await call("js", {
      // A JS index names a row of the preceding getAXState tree, not an MCP elementId.
      code: String.raw`var tree = await app.getAXState({emit:false,disableDiffing:true}); var incrementIndex = Number(tree.match(/\[(\d+)\] (?:@\S+ )?AXButton title="Increment"/)[1]); await app.click(incrementIndex,{key:"shift"}); await app.getAXState();`,
    });
    await eventually(
      fixtureState,
      (value) => Number(value.clicks) === clicksBefore + 2,
      "held-modifier click",
    );
    suiteContext.state = await observe();
    const stepper = element(
      suiteContext.state,
      // macOS 14 does not expose NSStepper's accessibility label; it is the only incrementor.
      (item) =>
        (item.description === "Fixture stepper" ||
          item.role === "AXIncrementor") &&
        item.actions.includes("AXIncrement"),
      "stepper",
    );
    await call("macos_secondary_action", {
      observationId: suiteContext.state.observationId,
      elementId: stepper.elementId,
      action: "AXIncrement",
    });
    await eventually(
      fixtureState,
      (value) => value.stepper === 1,
      "secondary AX action",
    );
    suiteContext.state = await observe();
    const slider = element(
      suiteContext.state,
      (item) => item.role === "AXSlider",
      "slider",
    );
    assert.ok(slider.bounds);
    await call("macos_drag", {
      observationId: suiteContext.state.observationId,
      x: slider.bounds.x + slider.bounds.width * 0.25,
      y: slider.bounds.y + slider.bounds.height / 2,
      to_x: slider.bounds.x + slider.bounds.width * 0.7,
      to_y: slider.bounds.y + slider.bounds.height / 2,
    });
    await eventually(
      fixtureState,
      (value) => typeof value.slider === "number" && value.slider > 50,
      "drag readback",
    );
    steps.push({ foregroundScrollDirections: await scrollDirections() });
    suiteContext.state = await observe();
    const feedback = (await call("macos_feedback")).data;
    assert.equal(feedback.realPointerWarping, false);
    assert.equal(
      feedback.cursorVisible,
      true,
      "virtual cursor remains visible after input",
    );
    if (typeof feedback.cursorWindowId === "number") {
      const capture = Bun.spawn(
        [
          "/usr/sbin/screencapture",
          "-x",
          "-o",
          "-l",
          String(feedback.cursorWindowId),
          resolve(directory, "virtual-cursor.png"),
        ],
        { stdout: "ignore", stderr: "pipe" },
      );
      // The Rust cursor overlay is excluded from screen capture by design
      // (NSWindowSharingType::None, crates/mcu-app/src/cursors.rs), so screenshots never contain
      // it and this capture is expected to fail. Visibility is asserted above; record the attempt.
      steps.push({
        virtualCursorCapture: {
          windowId: feedback.cursorWindowId,
          exit: await capture.exited,
        },
      });
    }
    await fixtureCommand("resize 760 600");
    await Bun.sleep(800);
    suiteContext.state = await observe();
    const resizedWindow = suiteContext.state.windows[0];
    const resizedCapture = await call("macos_screenshot", {
      app,
      windowId: resizedWindow.windowId,
    });
    const resizedImage = resizedCapture.result.content.find(
      (item) => item.type === "image",
    );
    assert.ok(resizedImage?.type === "image");
    const resizedPng = Buffer.from(resizedImage.data, "base64");
    // Images are scaled to a size budget, so the scale differs per window size: compare the
    // image with its own metadata and the metadata with the resized window.
    const resizedText = resizedCapture.result.content.find(
      (item) => item.type === "text",
    );
    assert.ok(resizedText?.type === "text");
    // The Rust result text is the {ok, data} envelope; the metadata is its data.
    const resizedParsed = JSON.parse(resizedText.text);
    const resizedMeta = (resizedParsed.data ?? resizedParsed) as {
      pixelWidth: number;
      pixelHeight: number;
      bounds: { width: number; height: number };
    };
    assert.deepEqual(
      [resizedPng.readUInt32BE(16), resizedPng.readUInt32BE(20)],
      [resizedMeta.pixelWidth, resizedMeta.pixelHeight],
      "screenshot matches its metadata",
    );
    assert.deepEqual(
      [resizedMeta.bounds.width, resizedMeta.bounds.height],
      [resizedWindow.bounds.Width, resizedWindow.bounds.Height],
      "screenshot follows the resized window",
    );
    await Bun.write(resolve(directory, "fixture-resized.png"), resizedPng);
    await call("js_reset");
    const reset = await call("js", { code: "nodeRepl.write(typeof app);" });
    assert.ok(
      reset.result.content.some(
        (item) => item.type === "text" && item.text === "undefined",
      ),
      "reset discards bindings",
    );
    await call("turn_ended", { hook_event_name: "Stop" });
    const ended = (await call("macos_feedback")).data;
    assert.equal(ended.cursorVisible, false, "turn cleanup hides cursor");
    assert.ok(
      ended.statusItemVisible === false || Number(ended.activeSessions) > 0,
      "menu-bar item hides when no task is active",
    );
    await call(
      "macos_observe",
      { app: "dev.novnski.nonexistent" },
      "app_not_running",
    );
    suiteContext.state = await observe();
    // Rust element ids are "r<n>" and an id the observation never listed is refused as
    // element_not_observed, before anything is sent (as in e2e/rust-press.ts).
    await call(
      "macos_click",
      { observationId: suiteContext.state.observationId, elementId: "r999999" },
      "element_not_observed",
    );
    if (permissions.screenRecording) {
      const capture = await call("macos_screenshot", {
        app,
        windowId: suiteContext.state.windows[0].windowId,
      });
      const image = capture.result.content.find(
        (item) => item.type === "image",
      );
      assert.ok(image && image.type === "image");
      await Bun.write(
        resolve(directory, "fixture.png"),
        Buffer.from(image.data, "base64"),
      );
    }
  }
}
