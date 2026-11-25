import assert from "node:assert/strict";
import { resolve } from "node:path";
import { launchInBackground } from "./focus-guard.js";
import type { Element } from "./run.js";
export async function phase1(suiteContext: {
  client: typeof import("./run.js").client;
  steps: typeof import("./run.js").steps;
  call: typeof import("./run.js").call;
  restoreApp: typeof import("./run.js").restoreApp;
  fixture: typeof import("./run.js").fixture;
  fixtureBundle: typeof import("./run.js").fixtureBundle;
  directory: typeof import("./run.js").directory;
  fixtureState: typeof import("./run.js").fixtureState;
  eventually: typeof import("./run.js").eventually;
  observe: typeof import("./run.js").observe;
  app: typeof import("./run.js").app;
  element: typeof import("./run.js").element;
  paste: typeof import("./run.js").paste;
  fixtureCommand: typeof import("./run.js").fixtureCommand;
}) {
  const {
    client,
    steps,
    call,
    fixtureBundle,
    directory,
    fixtureState,
    paste,
    eventually,
    observe,
    app,
    element,
    fixtureCommand,
  } = suiteContext;

  const inventory = await client.listTools();
  assert.ok(inventory.tools.length >= 13);
  const names = inventory.tools.map((tool) => tool.name);
  for (const retired of ["js", "js_reset"])
    assert.ok(
      !names.includes(retired),
      `retired tool is published: ${retired}`,
    );
  steps.push({ toolCount: inventory.tools.length });
  const permissions = (await call("macos_permissions")).data;
  assert.equal(
    permissions.accessibility,
    true,
    "Accessibility permission required; UI verification blocked",
  );
  const running = (await call("macos_list_apps")).data.apps as {
    bundleId: string;
    isFrontmost: boolean;
  }[];
  suiteContext.restoreApp = running.find((item) => item.isFrontmost)?.bundleId;
  suiteContext.fixture = await launchInBackground(
    resolve(fixtureBundle, ".."),
    [resolve(directory, "fixture-state.json")],
    async () => {
      const pid = (await fixtureState()).pid;
      return typeof pid === "number" ? pid : undefined;
    },
  );
  // The fixture writes its state before macOS publishes its Accessibility tree.
  // Wait for the actual control, not merely the process/window appearing.
  let state = await eventually(
    observe,
    (state) =>
      state.elements.some(
        (item) => item.role === "AXButton" && item.title === "Increment",
      ),
    "fixture Accessibility controls ready",
  );
  assert.ok(
    !state.elements.some((item) => item.role.startsWith("AXMenu")),
    "observation covers app windows, not the menu bar (Recent Items are unrelated user data)",
  );
  // The documented option must survive the MCP schema and reach the native observation.
  const menus = await call("macos_observe", { app, includeMenuBar: true });
  assert.ok(
    (menus.data.elements as Element[]).some(
      (item) => item.role === "AXMenuBar",
    ),
    "explicit menu-bar observation includes the native menu bar",
  );
  state = await observe();
  const button = element(
    state,
    (item) => item.role === "AXButton" && item.title === "Increment",
    "increment button",
  );
  await call("macos_click", {
    observationId: state.observationId,
    elementId: button.elementId,
  });
  await eventually(
    fixtureState,
    (value) => value.clicks === 1,
    "background AX click",
  );
  const old = state.observationId;
  state = await eventually(
    observe,
    (s) => s.elements.some((item) => item.value === "Clicks: 1"),
    "click readback",
  );
  await call(
    "macos_click",
    { observationId: old, elementId: button.elementId },
    "stale_observation",
  );
  const field = element(
    state,
    (item) => item.role === "AXTextField",
    "text field",
  );
  await call("macos_set_value", {
    observationId: state.observationId,
    elementId: field.elementId,
    text: "standalone verified",
  });
  state = await eventually(
    observe,
    (s) =>
      s.elements.some(
        (item) =>
          item.role === "AXTextField" && item.value === "standalone verified",
      ),
    "set value readback",
  );
  const backgroundStarted = Date.now();
  const beforeBackground = (await call("macos_permissions")).data;
  const backgroundField = element(
    state,
    (item) => item.role === "AXTextField",
    "background field",
  );
  assert.ok(backgroundField.bounds);
  await call("macos_click", {
    observationId: state.observationId,
    delivery: "background",
    x: backgroundField.bounds.x + 80,
    y: backgroundField.bounds.y + 15,
  });
  state = await observe();
  await call("macos_press_key", {
    observationId: state.observationId,
    delivery: "background",
    key: "cmd+a",
  });
  state = await observe();
  await call("macos_type_text", {
    observationId: state.observationId,
    delivery: "background",
    text: "Background verified",
  });
  state = await eventually(
    observe,
    (s) =>
      s.elements.some(
        (item) =>
          item.role === "AXTextField" && item.value === "Background verified",
      ),
    "background typing readback",
  );
  await call("macos_press_key", {
    observationId: state.observationId,
    delivery: "background",
    key: "cmd+a",
  });
  await paste("Background pasted", "text");
  await eventually(
    fixtureState,
    (value) => value.text === "Background pasted",
    "background clipboard paste",
  );
  const backgroundCapture = await call("macos_screenshot", {
    app,
    windowId: state.windows[0].windowId,
  });
  const backgroundImage = backgroundCapture.result.content.find(
    (item) => item.type === "image",
  );
  assert.ok(backgroundImage?.type === "image");
  await Bun.write(
    resolve(directory, "background-fixture.png"),
    Buffer.from(backgroundImage.data, "base64"),
  );
  // Background input must never make the app play the alert sound: refuse rather than send keys
  // that nothing can handle, and refuse secure-field and formatted-paste requests explicitly.
  state = await observe();
  const secret = element(
    state,
    (item) => item.description === "Fixture secret",
    "secure field",
  );
  await call(
    "macos_set_value",
    {
      observationId: state.observationId,
      elementId: secret.elementId,
      text: "x",
    },
    "secure_field",
  );
  // Failure cases: pressKey bypasses typeText's secure-field guard, including held keys and
  // the foreground session-tap route. Read the fixture's own length after each refusal.
  const verifySecureKeys = async () => {
    await fixtureCommand("focussecret");
    await Bun.sleep(300);
    for (const durationMs of [0, 100]) {
      const secureState = await observe();
      await call(
        "macos_press_key",
        {
          observationId: secureState.observationId,
          key: "a",
          durationMs,
          delivery: "background",
        },
        "secure_field",
      );
      assert.equal(
        (await fixtureState()).secureLength,
        0,
        "secure field unchanged by key input",
      );
    }
  };
  await verifySecureKeys();
  await fixtureCommand("focusnone");
  await Bun.sleep(300);
  state = await observe();
  const noFocusBefore = await fixtureState();
  await call(
    "macos_type_text",
    { observationId: state.observationId, delivery: "background", text: "x" },
    "no_text_focus",
  );
  state = await observe();
  await call(
    "macos_type_text",
    {
      observationId: state.observationId,
      target: "focused",
      delivery: "background",
      text: "x",
    },
    "no_focused_element",
  );
  state = await observe();
  await call(
    "macos_press_key",
    {
      observationId: state.observationId,
      delivery: "background",
      key: "escape",
    },
    "no_key_focus",
  );
  state = await observe();
  await call(
    "macos_press_key",
    {
      observationId: state.observationId,
      target: "focused",
      delivery: "background",
      key: "escape",
    },
    "no_focused_element",
  );
  // A control losing focus after observation remains a changed target, not missing focus.
  await fixtureCommand("focusrich");
  await Bun.sleep(300);
  state = await observe();
  await fixtureCommand("focusnone");
  await Bun.sleep(300);
  await call(
    "macos_type_text",
    {
      observationId: state.observationId,
      delivery: "background",
      text: "must-not-type",
    },
    "element_changed",
  );
  await Bun.sleep(150);
  const noFocusAfter = await fixtureState();
  for (const key of ["text", "richText", "secureLength", "attemptedBeeps"]) {
    assert.equal(
      noFocusAfter[key],
      noFocusBefore[key],
      `missing/stale focus changes no ${key}`,
    );
  }
  await fixtureCommand("focusrich");
  await Bun.sleep(300);
  state = await observe();
  await call(
    "macos_press_key",
    {
      observationId: state.observationId,
      delivery: "background",
      key: "cmd+k",
    },
    "shortcut_requires_foreground",
  );
  const beforeRefusal = await fixtureState();
  await paste("**x**", "md", "rich_paste_requires_foreground");
  const afterRefusal = await fixtureState();
  for (const key of ["richText", "pasteCalls"]) {
    assert.deepEqual(
      afterRefusal[key],
      beforeRefusal[key],
      `refused formatted paste kept ${key}`,
    );
  }
  // Line breaks into an AppKit text area are typed with a real Return between the lines, as a
  // person types them (docs/features/tool-loop.md, section 11i).
  await fixtureCommand("clearevents");
  await Bun.sleep(150);
  state = await observe();
  await call("macos_type_text", {
    observationId: state.observationId,
    text: "Line one\nLine two",
  });
  const typedLines = await eventually(
    fixtureState,
    (value) => String(value.richText).includes("Line one\nLine two"),
    "multi-line text in the rich view",
  );
  return {
    permissions,
    state,
    backgroundStarted,
    beforeBackground,
    verifySecureKeys,
    typedLines,
  };
}
