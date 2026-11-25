import assert from "node:assert/strict";
import type { State } from "./coherence.js";
import { verifyVolatileStatus } from "./coherence-volatile.js";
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
  client: typeof import("./coherence.js").client;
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
    client,
    app,
    button,
    stableWindows,
    pair,
    primaryWindow,
    records,
  } = suiteContext;

  assert.ok(button, "the preceding observation contains the Increment button");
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
    { observationId: oldObservation, elementId: button.elementId },
    "stale_observation",
  );
  const beforeRefusals = await fixtureState();
  await call(
    "macos_click",
    { observationId: oldObservation, x: 50, y: 50 },
    "stale_observation",
  );
  await call(
    "macos_drag",
    {
      observationId: oldObservation,
      points: [
        { x: 50, y: 50 },
        { x: 55, y: 55 },
      ],
    },
    "stale_observation",
  );
  const afterRefusals = await fixtureState();
  assert.equal(afterRefusals.clicks, beforeRefusals.clicks);
  assert.equal(afterRefusals.text, beforeRefusals.text);
  // Only fresh AX authority may dispatch after the animated capture failed.
  const freshTree = (await call("macos_observe", { app }))
    .data as unknown as State;
  const matches = freshTree.elements.filter(
    (element) => element.role === "AXButton" && element.title === "Increment",
  );
  assert.equal(matches.length, 1, "unique Increment button in current window");
  await call("macos_click", {
    observationId: freshTree.observationId,
    elementId: matches[0].elementId,
  });
  await until(fixtureState, (value) => value.clicks === 2);
  await command("animate off\nresize 760 680");
  await until(fixtureState, (value) => !value.animating);
  await stableWindows((value) => value.windows[0]?.bounds.Width === 760);
  suiteContext.state = await pair("resized-pair", primaryWindow);
  assert.equal(suiteContext.state.screenshot.bounds.width, 760);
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
  const captureId = suiteContext.state.screenshot.captureId;
  assert.equal(typeof captureId, "string");
  await call("macos_click", { observationId: captureId, x, y });
  await until(fixtureState, (value) => value.clicks === 3);
  await call(
    "macos_click",
    { observationId: captureId, x, y },
    "stale_observation",
  );
  assert.equal((await fixtureState()).clicks, 3);
  // The independent fixture projects only stable content, including its secure field.
  records.push({
    check: "value-only layout",
    ...(await verifyVolatileStatus(call, client)),
  });
  const clicksBeforeCaptureAction = (await fixtureState()).clicks;
  assert.equal(clicksBeforeCaptureAction, 3);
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
    const text = reply.result.content.find((item) => item.type === "text");
    assert.ok(
      text?.type === "text",
      "screenshot returns its metadata envelope",
    );
    const parsed: unknown = JSON.parse(text.text);
    assert.ok(
      parsed && typeof parsed === "object" && !Array.isArray(parsed),
      "metadata envelope is an object",
    );
    const envelope = parsed as { ok?: unknown; data?: unknown };
    assert.equal(envelope.ok, true);
    assert.ok(
      envelope.data &&
        typeof envelope.data === "object" &&
        !Array.isArray(envelope.data),
    );
    const metadata = envelope.data as Record<string, unknown>;
    assert.equal(typeof metadata.captureId, "string");
    assert.ok((metadata.captureId as string).length > 0);
    assert.equal(metadata.windowId, primaryWindow);
    for (const key of ["pixelWidth", "pixelHeight"] as const) {
      assert.ok(
        typeof metadata[key] === "number" &&
          Number.isSafeInteger(metadata[key]) &&
          metadata[key] > 0,
        `valid ${key}`,
      );
    }
    assert.ok(
      metadata.bounds &&
        typeof metadata.bounds === "object" &&
        !Array.isArray(metadata.bounds),
    );
    const bounds = metadata.bounds as Record<string, unknown>;
    for (const key of ["x", "y", "width", "height"] as const) {
      assert.ok(
        typeof bounds[key] === "number" && Number.isFinite(bounds[key]),
        `finite bounds.${key}`,
      );
    }
    assert.ok((bounds.width as number) > 0 && (bounds.height as number) > 0);
    const images = reply.result.content.filter((item) => item.type === "image");
    assert.equal(images.length, 1);
    const image = images[0];
    assert.equal(image.mimeType, "image/png");
    const png = Buffer.from(image.data, "base64");
    assert.ok(png.length >= 24);
    assert.equal(png.subarray(0, 8).toString("hex"), "89504e470d0a1a0a");
    assert.equal(png.readUInt32BE(16), metadata.pixelWidth);
    assert.equal(png.readUInt32BE(20), metadata.pixelHeight);
    records.push({ screenshotGeometry: metadata, pngDimensionsVerified: true });
    return metadata as {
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
  assert.equal(pixelClick.data.dispatched, true);
  assert.equal(pixelClick.data.requiresObservation, true);
  await until(
    fixtureState,
    (value) => value.clicks === clicksBeforeCaptureAction + 1,
  );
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
  assert.equal((await fixtureState()).clicks, clicksBeforeCaptureAction + 1);
  records.push({ check: "screenshot observation", capture, pixel });
  await pair("final-pair", primaryWindow);
  assert.ok(
    !JSON.stringify(records).includes('"data":"iVBOR'),
    "records keep image bytes in standalone files",
  );
  suiteContext.passed = true;
}
