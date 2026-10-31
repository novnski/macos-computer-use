import assert from "node:assert/strict";
import type { State } from "./coherence.js";
export async function phase3(suiteContext: {
  sheetPair: {
    result: {
      [x: string]: unknown;
      content: (
        | {
            type: "text";
            text: string;
            annotations?:
              | {
                  audience?: ("user" | "assistant")[] | undefined;
                  priority?: number | undefined;
                  lastModified?: string | undefined;
                }
              | undefined;
            _meta?: { [x: string]: unknown } | undefined;
          }
        | {
            type: "image";
            data: string;
            mimeType: string;
            annotations?:
              | {
                  audience?: ("user" | "assistant")[] | undefined;
                  priority?: number | undefined;
                  lastModified?: string | undefined;
                }
              | undefined;
            _meta?: { [x: string]: unknown } | undefined;
          }
        | {
            type: "audio";
            data: string;
            mimeType: string;
            annotations?:
              | {
                  audience?: ("user" | "assistant")[] | undefined;
                  priority?: number | undefined;
                  lastModified?: string | undefined;
                }
              | undefined;
            _meta?: { [x: string]: unknown } | undefined;
          }
        | {
            uri: string;
            name: string;
            type: "resource_link";
            description?: string | undefined;
            mimeType?: string | undefined;
            size?: number | undefined;
            annotations?:
              | {
                  audience?: ("user" | "assistant")[] | undefined;
                  priority?: number | undefined;
                  lastModified?: string | undefined;
                }
              | undefined;
            _meta?: { [x: string]: unknown } | undefined;
            icons?:
              | {
                  src: string;
                  mimeType?: string | undefined;
                  sizes?: string[] | undefined;
                  theme?: "light" | "dark" | undefined;
                }[]
              | undefined;
            title?: string | undefined;
          }
        | {
            type: "resource";
            resource:
              | {
                  uri: string;
                  text: string;
                  mimeType?: string | undefined;
                  _meta?: { [x: string]: unknown } | undefined;
                }
              | {
                  uri: string;
                  blob: string;
                  mimeType?: string | undefined;
                  _meta?: { [x: string]: unknown } | undefined;
                };
            annotations?:
              | {
                  audience?: ("user" | "assistant")[] | undefined;
                  priority?: number | undefined;
                  lastModified?: string | undefined;
                }
              | undefined;
            _meta?: { [x: string]: unknown } | undefined;
          }
      )[];
      _meta?:
        | {
            [x: string]: unknown;
            "io.modelcontextprotocol/serverInfo"?:
              | {
                  version: string;
                  name: string;
                  websiteUrl?: string | undefined;
                  description?: string | undefined;
                  icons?:
                    | {
                        src: string;
                        mimeType?: string | undefined;
                        sizes?: string[] | undefined;
                        theme?: "light" | "dark" | undefined;
                      }[]
                    | undefined;
                  title?: string | undefined;
                }
              | undefined;
          }
        | undefined;
      structuredContent?: unknown;
      isError?: boolean | undefined;
    };
    data: Record<string, unknown>;
  };
  command: typeof import("./coherence.js").command;
  until: typeof import("./coherence.js").until;
  fixtureState: typeof import("./coherence.js").fixtureState;
  state: State;
  call: typeof import("./coherence.js").call;
  app: string;
  button:
    | {
        elementId: string;
        role: string;
        title: string;
        value: string;
        description: string;
        bounds?: { x: number; y: number; width: number; height: number };
      }
    | undefined;
  stableWindows: (matches: (state: State) => boolean) => Promise<State>;
  pair: (
    name: string,
    windowId?: number,
    expectedText?: string,
  ) => Promise<State>;
  primaryWindow: number;
  records: typeof import("./coherence.js").records;
  passed: typeof import("./coherence.js").passed;
}) {
  const {
    sheetPair,
    command,
    until,
    fixtureState,
    call,
    app,
    button,
    stableWindows,
    pair,
    primaryWindow,
    records,
  } = suiteContext;

  assert.ok(
    Number(sheetPair.data.captureAttempts ?? 1) >= 2,
    `captureAttempts ${sheetPair.data.captureAttempts}`,
  );
  await command("closesheet");
  await until(fixtureState, (value) => !value.sheet);
  // The window title changes as well: structure moved, so no pair is returned.
  suiteContext.state = (await call("macos_observe", { app }))
    .data as unknown as State;
  await command("animate title");
  await until(fixtureState, (value) => value.animating);
  const oldObservation = suiteContext.state.observationId;
  const started = Date.now();
  // The image cannot be paired while the UI animates: the tree comes back alone, marked, and
  // with no image (docs/features/tool-loop.md, section 11p).
  const unpaired = await call("macos_observe", {
    app,
    includeScreenshot: true,
  });
  assert.equal(
    (unpaired.data.screenshotSkipped as { code?: string } | undefined)?.code,
    "observation_changed",
  );
  assert.equal(
    unpaired.result.content.filter((item) => item.type === "image").length,
    0,
  );
  assert.ok(
    Date.now() - started < 10000,
    "busy UI must answer within a bounded capture budget",
  );
  await call(
    "macos_click",
    { observationId: oldObservation, elementId: button!.elementId },
    "stale_observation",
  );
  const failedPair = await call(
    "js",
    { code: "await coherentApp.getAXStateAndScreenshot();" },
    true,
  );
  assert.equal(
    failedPair.result.content.filter((item) => item.type === "image").length,
    0,
  );
  // Coordinates from the earlier image are refused after the failed capture; element actions,
  // which read state first, still run (docs/features/tool-loop.md, section 2a).
  const refused = await call(
    "js",
    { code: "await coherentApp.click([50,50]);" },
    true,
  );
  assert.ok(
    JSON.stringify(refused.result.content).includes("fresh screenshot"),
  );
  await call("js", {
    code: String.raw`var incrementIndex = Number((await coherentApp.getAXState({emit:false, disableDiffing:true})).split("\n").find((line) => /\] AXButton "Increment"/.test(line)).match(/\[(\d+)\]/)[1]); await coherentApp.click(incrementIndex);`,
  });
  await until(fixtureState, (value) => value.clicks === 2);
  const oldCoordinates = await call(
    "js",
    { code: "await coherentApp.click([50,50]);" },
    true,
  );
  assert.ok(
    JSON.stringify(oldCoordinates.result.content).includes("fresh screenshot"),
  );
  assert.equal((await fixtureState()).clicks, 2);
  await command("animate off\nresize 760 680");
  await until(fixtureState, (value) => !value.animating);
  await stableWindows((value) => value.windows[0]?.bounds.Width === 760);
  suiteContext.state = await pair("resized-pair", primaryWindow);
  assert.equal(suiteContext.state.screenshot.bounds.width, 760);
  await call("js", {
    code: "await coherentApp.getAXStateAndScreenshot({emit:false});",
  });
  const currentButton = suiteContext.state.elements.find(
    (element) => element.title === "Increment",
  );
  assert.ok(currentButton?.bounds);
  const x =
    ((currentButton.bounds.x +
      currentButton.bounds.width / 2 -
      suiteContext.state.screenshot.bounds.x) *
      suiteContext.state.screenshot.pixelWidth) /
    suiteContext.state.screenshot.bounds.width;
  const y =
    ((currentButton.bounds.y +
      currentButton.bounds.height / 2 -
      suiteContext.state.screenshot.bounds.y) *
      suiteContext.state.screenshot.pixelHeight) /
    suiteContext.state.screenshot.bounds.height;
  await call("js", { code: `await coherentApp.click([${x},${y}]);` });
  await until(fixtureState, (value) => value.clicks === 3);
  const changedState = await call(
    "js",
    { code: `await coherentApp.click([${x},${y}]);` },
    true,
  );
  assert.ok(
    JSON.stringify(changedState.result.content).includes("app state changed"),
  );
  assert.equal((await fixtureState()).clicks, 3);
  // With no input since the screenshot only the layout counts: a status line that keeps changing
  // by itself leaves the image's coordinates usable (docs/features/tool-loop.md, section 11ac).
  await call("js", {
    code: "await coherentApp.getAXStateAndScreenshot({emit:false});",
  });
  await command("animate on");
  await until(fixtureState, (value) => value.animating === true);
  await Bun.sleep(150);
  await call("js", { code: `await coherentApp.click([${x},${y}]);` });
  await until(fixtureState, (value) => value.clicks === 4);
  await command("animate off");
  await until(fixtureState, (value) => !value.animating);
  // A window screenshot's captureId authorizes one action at x/y in that image's pixels, and
  // returns no next observation (docs/features/tool-loop.md, section 10).
  const before = (await call("macos_observe", { app }))
    .data as unknown as State;
  const increment = before.elements.find(
    (element) => element.title === "Increment",
  );
  assert.ok(increment?.bounds);
  const screenshot = async () => {
    const reply = await call("macos_screenshot", {
      app,
      windowId: primaryWindow,
      image: { scale: 0.5 },
    });
    return JSON.parse(
      (
        reply.result.content.find((item) => item.type === "text") as {
          text: string;
        }
      ).text,
    ) as {
      captureId: string;
      pixelWidth: number;
      pixelHeight: number;
      bounds: { x: number; y: number; width: number; height: number };
    };
  };
  const capture = await screenshot();
  const pixel = {
    x:
      ((increment.bounds.x + increment.bounds.width / 2 - capture.bounds.x) *
        capture.pixelWidth) /
      capture.bounds.width,
    y:
      ((increment.bounds.y + increment.bounds.height / 2 - capture.bounds.y) *
        capture.pixelHeight) /
      capture.bounds.height,
  };
  const pixelClick = await call("macos_click", {
    observationId: capture.captureId,
    ...pixel,
  });
  assert.equal(pixelClick.data.observationId, undefined);
  assert.match(String(pixelClick.data.message), /screenshot/);
  await until(fixtureState, (value) => value.clicks === 5);
  await call(
    "macos_click",
    { observationId: capture.captureId, ...pixel },
    "stale_observation",
  );
  const outside = await screenshot();
  await call(
    "macos_click",
    { observationId: outside.captureId, x: outside.pixelWidth + 50, y: 10 },
    "outside_app_window",
  );
  const batched = await call(
    "macos_batch",
    {
      app,
      observationId: outside.captureId,
      steps: [{ type: "click", ...pixel }],
    },
    true,
  );
  assert.ok(JSON.stringify(batched.result.content).includes("invalid_batch"));
  await Bun.sleep(300);
  assert.equal((await fixtureState()).clicks, 5);
  records.push({ check: "screenshot observation", capture, pixel });
  await pair("final-pair", primaryWindow);
  assert.ok(
    !JSON.stringify(records).includes('"data":"iVBOR'),
    "records keep image bytes in standalone files",
  );
  suiteContext.passed = true;
}
