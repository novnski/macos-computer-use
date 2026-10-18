import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { resolve } from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import {
  assertUserFocusKept,
  type BackgroundApp,
  foregroundSkipReason,
  foregroundTests,
  frontmostApp,
  launchInBackground,
} from "./focus-guard.js";
import { socketPath } from "./socket-dir.js";
import { stageTestWorker } from "./test-worker.js";

const root = resolve(import.meta.dir, "..");
await stageTestWorker(root);
// The daemon transport runs on a private socket: the shared control socket belongs to the user's
// own clients, which must never end up talking to a test build.
const privateSocket =
  process.env.MACOS_COMPUTER_USE_WORKER_MODE === "daemon" &&
  !process.env.MACOS_COMPUTER_USE_SOCKET_PATH
    ? socketPath()
    : undefined;
if (privateSocket) process.env.MACOS_COMPUTER_USE_SOCKET_PATH = privateSocket;
// Blocks that ran in both runs run once, where they belong (docs/features/evaluation.md, "E2E
// suite budget"). The daemon is the production worker (the default, and the CLI's), launched by
// LaunchServices rather than spawned, which macOS 14+ activation rules tell apart: foreground
// activation, the turn cleanup and the full-screen Space run in the daemon run (native-daemon).
// The forced-inversion scroll starts its own stdio server, so it runs in the stdio run (native).
const daemonRun = process.env.MACOS_COMPUTER_USE_WORKER_MODE === "daemon";
const daemonCovers =
  "covered by the daemon run (native-daemon), the production worker mode";
const stdioCovers =
  "covered by the stdio run (native): the case starts its own stdio server";
const directory = resolve(
  root,
  `artifacts/e2e-${new Date().toISOString().replace(/[:.]/g, "-")}`,
);
await mkdir(directory, { recursive: true });
const fixtureBundle = resolve(
  root,
  "build/macOS Computer Use Fixture.app/Contents",
);
await mkdir(`${fixtureBundle}/MacOS`, { recursive: true });
await Bun.write(
  `${fixtureBundle}/Info.plist`,
  `<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>dev.novnski.macos-computer-use.fixture</string><key>CFBundleName</key><string>macOS Computer Use Fixture</string><key>CFBundleExecutable</key><string>macos-computer-use-fixture</string><key>CFBundlePackageType</key><string>APPL</string></dict></plist>`,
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
    `${fixtureBundle}/MacOS/macos-computer-use-fixture`,
  ],
  { cwd: root, stdout: "inherit", stderr: "inherit" },
);
assert.equal(await compile.exited, 0, "fixture compile");

const client = new Client({ name: "macos-computer-use-e2e", version: "0.1.0" });
const transport = new StdioClientTransport({
  command: process.execPath,
  args: [resolve(root, "dist/server.js")],
  stderr: "pipe",
  env: {
    ...process.env,
    MACOS_COMPUTER_USE_WORKER_MODE:
      process.env.MACOS_COMPUTER_USE_WORKER_MODE ?? "stdio",
  } as Record<string, string>,
});
await client.connect(transport);
const steps: Record<string, unknown>[] = [];
let fixture: BackgroundApp | undefined;
let companion: ReturnType<typeof Bun.spawn> | undefined;
const userFront = frontmostApp();
const statePath = resolve(directory, "fixture-state.json");
const fixtureCommand = (text: string) => Bun.write(`${statePath}.cmd`, text);
async function clipboardText() {
  const paste = Bun.spawn(["pbpaste"], { stdout: "pipe" });
  return await new Response(paste.stdout).text();
}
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
  windows: {
    windowId: number;
    onScreen?: boolean;
    bounds: { X: number; Y: number; Width: number; Height: number };
  }[];
};
async function call(
  name: string,
  args: Record<string, unknown> = {},
  expectedError?: string,
  via: Client = client,
) {
  const result = await via.callTool({ name, arguments: args });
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
const app = "dev.novnski.macos-computer-use.fixture";
async function observe(): Promise<Observation> {
  const { data } = await call("macos_observe", { app });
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
// Wheel direction (regression from 4acd59c): each direction starts mid-document, so a wheel
// sent the wrong way can move and is caught. From the top, a wrong-way "down" cannot move and
// the scroll-bar fallback hid it. Besides the position, the sign of every wheel delta AppKit
// delivered must point the requested way (negative scrollingDelta scrolls toward the end), so
// a fallback that repairs a wrong-way wheel still fails here. Tested under this Mac's
// natural-scrolling setting only (docs/features/chromium-input.md, "Scroll direction").
async function scrollDirections() {
  const results: Record<string, unknown>[] = [];
  for (const [direction, axis, sign] of [
    ["down", "scrollY", 1],
    ["up", "scrollY", -1],
    ["right", "scrollX", 1],
    ["left", "scrollX", -1],
  ] as const) {
    await fixtureCommand("scroll 300 600\nclearevents");
    const start = await eventually(
      fixtureState,
      (value) =>
        Math.abs(Number(value.scrollX) - 300) < 1 &&
        Math.abs(Number(value.scrollY) - 600) < 1 &&
        (value.events as unknown[]).length === 0,
      `${direction} scroll start position`,
    );
    const state = await observe();
    const dispatched = await call("macos_scroll", {
      observationId: state.observationId,
      elementId: element(
        state,
        (item) =>
          item.role === "AXScrollArea" &&
          item.description !== "Fixture rich text area",
        "scroll area",
      ).elementId,
      direction,
      amount: 150,
      delivery: "background",
    });
    await eventually(
      fixtureState,
      (value) => (Number(value[axis]) - Number(start[axis])) * sign > 0,
      `${direction} scroll moves ${direction}`,
    );
    // AppKit smooths one wheel event over about 250 ms; read after the tail.
    await Bun.sleep(400);
    const settled = await fixtureState();
    const wheel = (settled.events as Record<string, number>[])
      .filter((event) => event.type === 22)
      .map((event) => ({
        towardEnd: -(axis === "scrollY" ? event.deltaY : event.deltaX),
        inverted: event.inverted,
        cgInverted: event.cgInverted,
      }));
    const scroll = dispatched.data.scroll as Record<string, unknown>;
    results.push({
      direction,
      before: start[axis],
      after: settled[axis],
      scroll,
      wheelEvents: wheel.length,
      firstWheel: wheel[0],
    });
    assert.ok(
      (Number(settled[axis]) - Number(start[axis])) * sign > 0,
      `${direction} scroll stays moved ${direction}: ${JSON.stringify(results.at(-1))}`,
    );
    assert.ok(
      wheel.every((event) => event.towardEnd * sign >= 0),
      `every delivered ${direction} wheel delta points ${direction}: ${JSON.stringify(results.at(-1))}`,
    );
    assert.equal(
      scroll.direction,
      "requested",
      `${direction} result reports the observed direction: ${JSON.stringify(scroll)}`,
    );
  }
  return results;
}
// A wheel that went the wrong way must be repaired through the scroll bar and reported as
// `wheel: "opposite"`, never as moved. A second stdio worker is given the opposite inversion
// (MACOS_COMPUTER_USE_WHEEL_INVERTED), so its wheel really goes up for "down" where this session
// honors wheels. Where wheels are ignored (a VM), the repair reports `ignored` instead.
async function wrongWayScroll(measured: Record<string, unknown>) {
  const inverted = (measured.wheelInversion as { inverted: boolean }).inverted;
  const forced = new Client({
    name: "macos-computer-use-e2e-wrong-way",
    version: "0.1.0",
  });
  await forced.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: [resolve(root, "dist/server.js")],
      stderr: "pipe",
      env: {
        ...process.env,
        MACOS_COMPUTER_USE_WORKER_MODE: "stdio",
        MACOS_COMPUTER_USE_WHEEL_INVERTED: inverted ? "0" : "1",
      } as Record<string, string>,
    }),
  );
  try {
    await fixtureCommand("scroll 300 600\nclearevents");
    const start = await eventually(
      fixtureState,
      (value) =>
        Math.abs(Number(value.scrollY) - 600) < 1 &&
        (value.events as unknown[]).length === 0,
      "wrong-way scroll start position",
    );
    const state = (await call("macos_observe", { app }, undefined, forced))
      .data as unknown as Observation;
    const scroll = (
      await call(
        "macos_scroll",
        {
          observationId: state.observationId,
          elementId: element(
            state,
            (item) =>
              item.role === "AXScrollArea" &&
              item.description !== "Fixture rich text area",
            "scroll area",
          ).elementId,
          direction: "down",
          amount: 150,
          delivery: "background",
        },
        undefined,
        forced,
      )
    ).data.scroll as Record<string, unknown>;
    await Bun.sleep(400);
    const settled = await fixtureState();
    const wheel = (settled.events as Record<string, number>[])
      .filter((event) => event.type === 22)
      .map((event) => -event.deltaY);
    const result = {
      before: start.scrollY,
      after: settled.scrollY,
      scroll,
      wheelTowardEnd: wheel.slice(0, 4),
    };
    const detail = JSON.stringify(result);
    assert.equal(
      (scroll.wheelInversion as { source: string }).source,
      "override",
      detail,
    );
    assert.ok(!("moved" in scroll), `no moved flag: ${detail}`);
    assert.equal(scroll.route, "scroll_bar", detail);
    assert.equal(
      scroll.wheel,
      measured.route === "wheel_event" ? "opposite" : "ignored",
      detail,
    );
    if (scroll.wheel === "opposite")
      assert.ok(
        wheel.some((delta) => delta < 0),
        `the forced wheel really went up: ${detail}`,
      );
    assert.equal(scroll.direction, "requested", detail);
    assert.ok(Number(settled.scrollY) > Number(start.scrollY), detail);
    return result;
  } finally {
    await forced.close();
    // The other worker's wheel is external input to this session's intervention monitor, which
    // requires a fresh read after 750 ms without target input before the next action.
    await Bun.sleep(1000);
    await observe();
  }
}
let outcome = "failed";
let failure: string | undefined;
try {
  const inventory = await client.listTools();
  assert.ok(inventory.tools.length >= 13);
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
  restoreApp = running.find((item) => item.isFrontmost)?.bundleId;
  fixture = await launchInBackground(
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
  await call(
    "macos_type_text",
    { observationId: state.observationId, delivery: "background", text: "x" },
    "no_text_focus",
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
  const richRefusal = await call("js", {
    code: 'try { await bgApp.paste("**x**", {format:"md"}); nodeRepl.write("pasted") } catch (error) { nodeRepl.write(String(error.message)) }',
  });
  assert.ok(
    JSON.stringify(richRefusal.result.content).includes(
      "rich_paste_requires_foreground",
    ),
    "formatted background paste is refused, not silently dropped",
  );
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
  assert.ok(
    (typedLines.events as { type: number; key?: number }[]).some(
      (event) => event.type === 10 && event.key === 36,
    ),
    "the line break arrived as the Return key",
  );
  assert.equal(
    (await call("macos_feedback")).data.statusItemVisible,
    true,
    "menu-bar item is visible while a task is active",
  );
  // The agent cursor is drawn only above a target window the user can see: never over another
  // Space such as the user's full-screen video, and not for a hidden app.
  const onScreen = (s: Observation) =>
    (s.windows as { onScreen?: boolean }[]).some((item) => item.onScreen);
  for (const visible of [true, false]) {
    if (!visible) {
      await fixtureCommand("hide");
      await eventually(observe, (s) => !onScreen(s), "fixture hidden");
    }
    state = await observe();
    const target = element(
      state,
      (item) => item.role === "AXButton" && item.title === "Increment",
      "increment button",
    );
    const before = Number((await fixtureState()).clicks);
    await call("macos_click", {
      observationId: state.observationId,
      elementId: target.elementId,
    });
    await eventually(
      fixtureState,
      (value) => Number(value.clicks) === before + 1,
      visible ? "click on visible window" : "click on hidden app",
    );
    assert.equal(
      (await call("macos_feedback")).data.cursorVisible,
      visible,
      visible
        ? "cursor is drawn above a visible target window"
        : "no cursor is drawn for a target the user cannot see",
    );
  }
  await fixtureCommand("unhide");
  await eventually(observe, onScreen, "fixture shown again");
  const backgroundScroll = await scrollDirections();
  steps.push({
    backgroundScrollDirections: backgroundScroll,
    wrongWayScroll: daemonRun
      ? stdioCovers
      : await wrongWayScroll(
          backgroundScroll[0].scroll as Record<string, unknown>,
        ),
  });
  const afterBackground = (await call("macos_permissions")).data;
  if (afterBackground.frontmostPid !== beforeBackground.frontmostPid) {
    // The user may switch apps while the suite runs; only a test app taking the foreground fails.
    assert.notEqual(
      afterBackground.frontmostPid,
      fixture?.pid,
      "background input must preserve global focus",
    );
    steps.push({
      backgroundFocusVerification: assertUserFocusKept(
        { bundleId: "", pid: Number(beforeBackground.frontmostPid) },
        "background input",
      ),
    });
  }
  // Hardware idle time (no permission needed): a real user move during the steps is not ours.
  if (
    Number(afterBackground.secondsSinceUserPointerMove) <
    (Date.now() - backgroundStarted) / 1000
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
  if (!foregroundTests || !daemonRun)
    steps.push({
      foregroundSteps: foregroundTests ? daemonCovers : foregroundSkipReason,
    });
  else {
    await call("macos_activate_app", { app });
    await eventually(
      async () => (await call("macos_permissions")).data,
      (value) => value.frontmostPid === fixture?.pid,
      "actual foreground activation",
    );
    await eventually(
      fixtureState,
      (value) => value.frontmost === true,
      "fixture foreground",
    );
    await verifySecureKeys();
    state = await observe();
    const edit = element(
      state,
      (item) => item.role === "AXTextField",
      "text field",
    );
    assert.ok(edit.bounds);
    await call("macos_click", {
      observationId: state.observationId,
      x: edit.bounds.x + edit.bounds.width / 2,
      y: edit.bounds.y + edit.bounds.height / 2,
    });
    state = await observe();
    await call("macos_press_key", {
      observationId: state.observationId,
      key: "cmd+a",
    });
    state = await observe();
    await call("macos_type_text", {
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
    const persistent = await call("js", {
      code: "nodeRepl.write(typeof app);",
    });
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
    // Formatted paste in front keeps its styles, restores the clipboard, and still works after the
    // background input above (synthetic activation once broke the app's own shortcuts).
    const clipboardBefore = await clipboardText();
    await fixtureCommand("focusrich");
    await Bun.sleep(300);
    await call("js", {
      code: 'await app.paste("**E2E bold** text", {format:"md"});',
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
      code: `await app.click(${Number(increment.elementId)},{key:"shift"}); await app.getAXState();`,
    });
    await eventually(
      fixtureState,
      (value) => Number(value.clicks) === clicksBefore + 2,
      "held-modifier click",
    );
    state = await observe();
    const stepper = element(
      state,
      // macOS 14 does not expose NSStepper's accessibility label; it is the only incrementor.
      (item) =>
        (item.description === "Fixture stepper" ||
          item.role === "AXIncrementor") &&
        item.actions.includes("AXIncrement"),
      "stepper",
    );
    await call("macos_secondary_action", {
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
    await call("macos_drag", {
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
    steps.push({ foregroundScrollDirections: await scrollDirections() });
    state = await observe();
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
      assert.equal(await capture.exited, 0, "virtual cursor capture");
    }
    await fixtureCommand("resize 760 600");
    await Bun.sleep(800);
    state = await observe();
    const resizedWindow = state.windows[0];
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
    const resizedMeta = JSON.parse(resizedText.text) as {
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
    state = await observe();
    await call(
      "macos_click",
      { observationId: state.observationId, elementId: "999999" },
      "unknown_element",
    );
    if (permissions.screenRecording) {
      const capture = await call("macos_screenshot", {
        app,
        windowId: state.windows[0].windowId,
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
  // The user works in a full-screen app on its own Space; the fixture stays on the desktop Space.
  if (!foregroundTests || !daemonRun)
    steps.push({
      fullScreenSpace: foregroundTests ? daemonCovers : foregroundSkipReason,
    });
  else if (process.env.MACOS_COMPUTER_USE_E2E_SKIP_SPACES !== "1") {
    const companionState = resolve(directory, "companion-state.json");
    companion = Bun.spawn(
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
    const target = String(fixture?.pid);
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
    const offButton = element(
      offSpace,
      (item) => item.role === "AXButton" && item.title === "Increment",
      "off-Space increment button",
    );
    assert.ok(offButton.bounds);
    const clicksBefore = Number((await fixtureState()).clicks);
    await call("macos_click", {
      observationId: offSpace.observationId,
      x: offButton.bounds.x + offButton.bounds.width / 2,
      y: offButton.bounds.y + offButton.bounds.height / 2,
    });
    await eventually(
      fixtureState,
      (value) => Number(value.clicks) === clicksBefore + 1,
      "coordinate click reaches the off-Space window",
    );
    const companionFront = (await call("macos_permissions")).data;
    assert.equal(
      companionFront.frontmostPid,
      companion.pid,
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
    companion.kill();
    await companion.exited;
    companion = undefined;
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
  if (foregroundTests && restoreApp) {
    await call("macos_activate_app", { app: restoreApp });
    await eventually(
      async () => frontmostApp(),
      (front) => front.bundleId === restoreApp,
      "user app restored after foreground steps",
    ).catch(() => {});
  }
  steps.push({ userFocus: assertUserFocusKept(userFront, "native E2E") });
  outcome = "passed";
} catch (error) {
  failure = error instanceof Error ? error.stack : String(error);
  console.error(failure);
  process.exitCode = 1;
} finally {
  if (foregroundTests && restoreApp)
    await call("macos_activate_app", { app: restoreApp }).catch(() => {});
  companion?.kill();
  fixture?.kill();
  if (fixture) await fixture.exited;
  await client.close();
  if (privateSocket) {
    const { queryWorker } = await import("../src/native.js");
    await queryWorker("shutdown_if_idle", privateSocket).catch(() => {});
  }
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
