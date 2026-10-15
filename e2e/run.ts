import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { resolve } from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";

const root = resolve(import.meta.dir, "..");
const directory = resolve(
  root,
  `artifacts/e2e-${new Date().toISOString().replace(/[:.]/g, "-")}`,
);
await mkdir(directory, { recursive: true });
const fixtureBundle = resolve(root, "build/Desktop Use Fixture.app/Contents");
await mkdir(`${fixtureBundle}/MacOS`, { recursive: true });
await Bun.write(
  `${fixtureBundle}/Info.plist`,
  `<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>dev.novnski.desktop-use.fixture</string><key>CFBundleName</key><string>Desktop Use Fixture</string><key>CFBundleExecutable</key><string>desktop-use-fixture</string><key>CFBundlePackageType</key><string>APPL</string></dict></plist>`,
);
const probe = Bun.spawn(
  ["xcrun", "clang", "-c", "e2e/AlertProbe.c", "-o", "build/AlertProbe.o"],
  { cwd: root, stdout: "inherit", stderr: "inherit" },
);
assert.equal(await probe.exited, 0, "alert probe compile");
const compile = Bun.spawn(
  [
    "xcrun",
    "swiftc",
    "-swift-version",
    "5",
    "-framework",
    "AppKit",
    "e2e/Fixture.swift",
    "build/AlertProbe.o",
    "-o",
    `${fixtureBundle}/MacOS/desktop-use-fixture`,
  ],
  { cwd: root, stdout: "inherit", stderr: "inherit" },
);
assert.equal(await compile.exited, 0, "fixture compile");

const client = new Client({ name: "desktop-use-e2e", version: "0.1.0" });
const transport = new StdioClientTransport({
  command: process.execPath,
  args: [resolve(root, "dist/server.js")],
  stderr: "pipe",
  env: {
    ...process.env,
    DESKTOP_USE_WORKER_MODE: process.env.DESKTOP_USE_WORKER_MODE ?? "stdio",
  } as Record<string, string>,
});
await client.connect(transport);
const steps: Record<string, unknown>[] = [];
let fixture: ReturnType<typeof Bun.spawn> | undefined;
let restoreApp: string | undefined;
type Element = {
  elementId: string;
  role: string;
  title: string;
  value: string;
  description: string;
  actions: string[];
  bounds?: { x: number; y: number; width: number; height: number };
};
type Observation = {
  observationId: string;
  elements: Element[];
  windows: { windowId: number }[];
};
async function call(
  name: string,
  args: Record<string, unknown> = {},
  expectedError?: string,
) {
  const result = await client.callTool({ name, arguments: args });
  const structured = result.structuredContent as
    | {
        ok: boolean;
        data?: Record<string, unknown>;
        error?: { code: string; message: string };
      }
    | undefined;
  steps.push({
    name,
    args,
    result: structured ?? {
      content: result.content.map((item) =>
        item.type === "image"
          ? { type: item.type, mimeType: item.mimeType }
          : item,
      ),
    },
  });
  if (expectedError) assert.equal(structured?.error?.code, expectedError);
  else
    assert.equal(
      result.isError ?? false,
      false,
      JSON.stringify(structured ?? result.content),
    );
  return { result, data: structured?.data ?? {} };
}
const app = "dev.novnski.desktop-use.fixture";
async function observe(): Promise<Observation> {
  const { data } = await call("desktop_observe", { app });
  return data as unknown as Observation;
}
async function eventually<T>(
  read: () => Promise<T>,
  predicate: (value: T) => boolean,
  label: string,
): Promise<T> {
  const deadline = Date.now() + 8000;
  do {
    const value = await read();
    if (predicate(value)) return value;
    await Bun.sleep(150);
  } while (Date.now() < deadline);
  throw new Error(`Postcondition failed: ${label}`);
}
async function fixtureState(): Promise<Record<string, unknown>> {
  const file = Bun.file(resolve(directory, "fixture-state.json"));
  return (await file.exists()) ? await file.json() : {};
}
function element(
  state: Observation,
  predicate: (item: Element) => boolean,
  label: string,
): Element {
  const found = state.elements.find(predicate);
  assert.ok(found, `${label} missing from accessibility observation`);
  return found;
}
let outcome = "failed";
let failure: string | undefined;
try {
  const inventory = await client.listTools();
  assert.ok(inventory.tools.length >= 13);
  steps.push({ toolCount: inventory.tools.length });
  const permissions = (await call("desktop_permissions")).data;
  assert.equal(
    permissions.accessibility,
    true,
    "Accessibility permission required; UI verification blocked",
  );
  const running = (await call("desktop_list_apps")).data.apps as {
    bundleId: string;
    isFrontmost: boolean;
  }[];
  restoreApp = running.find((item) => item.isFrontmost)?.bundleId;
  fixture = Bun.spawn(
    [
      `${fixtureBundle}/MacOS/desktop-use-fixture`,
      resolve(directory, "fixture-state.json"),
    ],
    { cwd: root, stdout: "ignore", stderr: "pipe" },
  );
  await eventually(
    fixtureState,
    (state) => typeof state.pid === "number",
    "fixture started",
  );
  if (restoreApp) await call("desktop_activate_app", { app: restoreApp });
  let state = await observe();
  const button = element(
    state,
    (item) => item.role === "AXButton" && item.title === "Increment",
    "increment button",
  );
  await call("desktop_click", {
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
    "desktop_click",
    { observationId: old, elementId: button.elementId },
    "stale_observation",
  );
  const field = element(
    state,
    (item) => item.role === "AXTextField",
    "text field",
  );
  await call("desktop_set_value", {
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
  const beforeBackground = (await call("desktop_permissions")).data;
  const backgroundField = element(
    state,
    (item) => item.role === "AXTextField",
    "background field",
  );
  assert.ok(backgroundField.bounds);
  await call("desktop_click", {
    observationId: state.observationId,
    delivery: "background",
    x: backgroundField.bounds.x + 80,
    y: backgroundField.bounds.y + 15,
  });
  state = await observe();
  await call("desktop_press_key", {
    observationId: state.observationId,
    delivery: "background",
    key: "cmd+a",
  });
  state = await observe();
  await call("desktop_type_text", {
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
  await call("js", {
    code: `var bgApp = await cua.getApp(${JSON.stringify(app)});`,
  });
  await call("js", {
    code: 'await bgApp.pressKey("super+a"); await bgApp.paste("Background pasted"); await bgApp.getAXState();',
  });
  await eventually(
    fixtureState,
    (value) => value.text === "Background pasted",
    "background clipboard paste",
  );
  const backgroundCapture = await call("desktop_screenshot", {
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
  const afterBackground = (await call("desktop_permissions")).data;
  assert.equal(
    afterBackground.frontmostPid,
    beforeBackground.frontmostPid,
    "background input must preserve global focus",
  );
  if (
    Number(afterBackground.userPointerMovements) >
    Number(beforeBackground.userPointerMovements)
  ) {
    steps.push({
      backgroundPointerVerification:
        "concurrent physical/user pointer movement observed",
      before: beforeBackground.hardwarePointer,
      after: afterBackground.hardwarePointer,
    });
  } else {
    assert.deepEqual(
      afterBackground.hardwarePointer,
      beforeBackground.hardwarePointer,
      "background input must not move hardware pointer",
    );
  }
  await call("desktop_activate_app", { app });
  await eventually(
    async () => (await call("desktop_permissions")).data,
    (value) => value.frontmostPid === fixture?.pid,
    "actual foreground activation",
  );
  await eventually(
    fixtureState,
    (value) => value.frontmost === true,
    "fixture foreground",
  );
  state = await observe();
  const edit = element(
    state,
    (item) => item.role === "AXTextField",
    "text field",
  );
  assert.ok(edit.bounds);
  await call("desktop_click", {
    observationId: state.observationId,
    x: edit.bounds.x + edit.bounds.width / 2,
    y: edit.bounds.y + edit.bounds.height / 2,
  });
  state = await observe();
  await call("desktop_press_key", {
    observationId: state.observationId,
    key: "cmd+a",
  });
  state = await observe();
  await call("desktop_type_text", {
    observationId: state.observationId,
    text: "Typed through MCP ✓",
  });
  state = await eventually(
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
  const persistent = await call("js", { code: "nodeRepl.write(typeof app);" });
  assert.ok(
    persistent.result.content.some(
      (item) => item.type === "text" && item.text === "object",
    ),
    "persistent cua app binding",
  );
  await call("js", {
    code: String.raw`var tree = await app.getAXState({emit:false,disableDiffing:true}); var fieldIndex = Number(tree.match(/\[(\d+)\] AXTextField/)[1]); await app.selectText(fieldIndex,"Typed through MCP ✓"); await app.typeText("Unicode 123456789012😀 boundary"); await app.getAXState();`,
  });
  state = await eventually(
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
    code: 'await app.paste("Pasted through compatible cua"); await app.getAXState();',
  });
  state = await eventually(
    observe,
    (s) =>
      s.elements.some(
        (item) =>
          item.role === "AXTextField" &&
          item.value === "Pasted through compatible cua",
      ),
    "JS paste readback",
  );
  const imageInfo = await call("js", {
    code: "var shot = await app.getScreenshot({emit:false}); nodeRepl.write(JSON.stringify({width:Buffer.from(shot).readUInt32BE(16),height:Buffer.from(shot).readUInt32BE(20)}));",
  });
  const imageText = imageInfo.result.content.find(
    (item) => item.type === "text",
  );
  assert.ok(imageText?.type === "text");
  const dimensions = JSON.parse(imageText.text) as {
    width: number;
    height: number;
  };
  const currentWindow = (
    state.windows[0] as unknown as {
      bounds: { X: number; Y: number; Width: number; Height: number };
    }
  ).bounds;
  const increment = element(
    state,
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
  await call("js", {
    code: `await app.click([${pixelX},${pixelY}],{durationMs:120}); await app.getAXState();`,
  });
  await eventually(
    fixtureState,
    (value) => value.clicks === 2,
    "screenshot-coordinate timed click",
  );
  await call("js", {
    code: `await app.click(${Number(increment.elementId)},{key:"shift"}); await app.getAXState();`,
  });
  await eventually(
    fixtureState,
    (value) => value.clicks === 3,
    "held-modifier click",
  );
  state = await observe();
  const stepper = element(
    state,
    (item) =>
      item.description === "Fixture stepper" &&
      item.actions.includes("AXIncrement"),
    "stepper",
  );
  await call("desktop_secondary_action", {
    observationId: state.observationId,
    elementId: stepper.elementId,
    action: "AXIncrement",
  });
  await eventually(
    fixtureState,
    (value) => value.stepper === 1,
    "secondary AX action",
  );
  state = await observe();
  const slider = element(state, (item) => item.role === "AXSlider", "slider");
  assert.ok(slider.bounds);
  await call("desktop_drag", {
    observationId: state.observationId,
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
  state = await observe();
  const scrollArea = element(
    state,
    (item) => item.role === "AXScrollArea",
    "scroll area",
  );
  await call("desktop_scroll", {
    observationId: state.observationId,
    elementId: scrollArea.elementId,
    direction: "down",
    amount: 300,
  });
  await eventually(
    fixtureState,
    (value) => typeof value.scrollY === "number" && value.scrollY > 0,
    "scroll readback",
  );
  state = await observe();
  const feedback = (await call("desktop_feedback")).data;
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
    assert.equal(await capture.exited, 0, "virtual cursor capture");
  }
  await call("js_reset");
  const reset = await call("js", { code: "nodeRepl.write(typeof app);" });
  assert.ok(
    reset.result.content.some(
      (item) => item.type === "text" && item.text === "undefined",
    ),
    "reset discards bindings",
  );
  await call("turn_ended", { hook_event_name: "Stop" });
  assert.equal(
    (await call("desktop_feedback")).data.cursorVisible,
    false,
    "turn cleanup hides cursor",
  );
  await call(
    "desktop_observe",
    { app: "dev.novnski.nonexistent" },
    "app_not_running",
  );
  state = await observe();
  await call(
    "desktop_click",
    { observationId: state.observationId, elementId: "999999" },
    "unknown_element",
  );
  if (permissions.screenRecording) {
    const capture = await call("desktop_screenshot", {
      app,
      windowId: state.windows[0].windowId,
    });
    const image = capture.result.content.find((item) => item.type === "image");
    assert.ok(image && image.type === "image");
    await Bun.write(
      resolve(directory, "fixture.png"),
      Buffer.from(image.data, "base64"),
    );
  }
  const finalFixture = await fixtureState();
  steps.push({ fixtureVerification: finalFixture });
  assert.equal(
    finalFixture.attemptedBeeps,
    0,
    "input must not trigger an AppKit alert beep",
  );
  outcome = "passed";
} catch (error) {
  failure = error instanceof Error ? error.stack : String(error);
  console.error(failure);
  process.exitCode = 1;
} finally {
  if (restoreApp)
    await call("desktop_activate_app", { app: restoreApp }).catch(() => {});
  fixture?.kill();
  if (fixture) await fixture.exited;
  await client.close();
  await Bun.write(
    resolve(directory, "result.json"),
    JSON.stringify(
      { outcome, failure, observedAt: new Date().toISOString(), steps },
      null,
      2,
    ),
  );
  console.log(JSON.stringify({ outcome, artifact: directory }));
}
