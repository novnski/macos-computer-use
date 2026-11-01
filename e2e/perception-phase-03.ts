import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import type { Client } from "@modelcontextprotocol/client";
import { validateImage } from "../src/images.js";
import type {
  Content,
  Element,
  ImageMeta,
  Structured,
  ZoomMeta,
} from "./perception.js";
export async function phase3(suiteContext: {
  shot: {
    bytes: Buffer<ArrayBuffer>;
    image: { type: "image"; data: string; mimeType: string };
  };
  dir: typeof import("./perception.js").dir;
  check: typeof import("./perception.js").check;
  meta: ImageMeta;
  ok: typeof import("./perception.js").ok;
  after: {
    client: Client;
    call: (
      name: string,
      args?: Record<string, unknown>,
    ) => Promise<{
      content: Content[];
      structured: Structured | undefined;
      isError: boolean;
      ms: number;
    }>;
    stderr: () => string;
  };
  app: typeof import("./perception.js").app;
  ocr: typeof import("./perception.js").ocr;
  centre: typeof import("./perception.js").centre;
  measure: typeof import("./perception.js").measure;
  metaOf: typeof import("./perception.js").metaOf;
  imageOf: typeof import("./perception.js").imageOf;
  windowId: number;
  fails: typeof import("./perception.js").fails;
  fixtureState: typeof import("./perception.js").fixtureState;
  until: typeof import("./perception.js").until;
  jsOutput: typeof import("./perception.js").jsOutput;
}) {
  const {
    shot,
    dir,
    check,
    meta,
    ok,
    after,
    app,
    ocr,
    centre,
    measure,
    metaOf,
    imageOf,
    windowId,
    fails,
    fixtureState,
    until,
    jsOutput,
  } = suiteContext;

  const shotInfo = validateImage(shot.bytes);
  const pngPath = resolve(dir, "after-default.png");
  await writeFile(pngPath, shot.bytes);
  check(
    "default screenshot fits 1568 px and 1.15 MP and matches its metadata",
    shotInfo.mimeType === "image/png" &&
      shotInfo.width === meta.pixelWidth &&
      shotInfo.height === meta.pixelHeight &&
      Math.max(meta.pixelWidth, meta.pixelHeight) <= 1568 &&
      meta.pixelWidth * meta.pixelHeight <= 1150000 &&
      meta.pixelWidth <= meta.sourcePixelWidth &&
      Math.abs(meta.pixelsPerPoint - meta.pixelWidth / meta.bounds.width) <
        0.001,
    { shotInfo, meta },
  );
  // Pixel mapping: OCR the returned image, compare with AX bounds, click the OCR'd pixel.
  const found = await ok(after, "macos_find", {
    app,
    role: "button",
    title: "Increment",
  });
  const foundData = found.structured?.data as {
    observationId: string;
    total: number;
    matches: Element[];
  };
  check(
    "macos_find returns the Increment button",
    foundData.total === 1 && foundData.matches[0]?.title === "Increment",
    foundData,
  );
  const button = foundData.matches[0];
  assert.ok(button.bounds);
  const lines = ocr(pngPath);
  const label = lines.find((line) => line.text.trim() === "Increment");
  check("OCR reads Increment in the default screenshot", !!label, lines);
  assert.ok(label);
  const [ocrX, ocrY] = centre(label.box);
  const expectedX =
    (button.bounds.x + button.bounds.width / 2 - meta.bounds.x) *
    meta.pixelsPerPoint;
  const expectedY =
    (button.bounds.y + button.bounds.height / 2 - meta.bounds.y) *
    meta.pixelsPerPoint;
  check(
    "the button's text sits where its AX bounds map in the scaled image",
    Math.abs(ocrX - expectedX) < 10 && Math.abs(ocrY - expectedY) < 10,
    { ocr: [ocrX, ocrY], expected: [expectedX, expectedY] },
  );

  // Zoom before any action: full density, same capture, readable.
  const margin = 12;
  const zoomRegion = {
    x: label.box.x - margin,
    y: label.box.y - margin,
    width: label.box.width + 2 * margin,
    height: label.box.height + 2 * margin,
  };
  const zoomReply = await measure(
    after,
    "after",
    "zoom Increment label",
    "macos_zoom",
    { imageRegion: zoomRegion },
  );
  const zoomMeta = metaOf<ZoomMeta>(zoomReply.reply);
  const zoomPath = resolve(dir, "after-zoom.png");
  await writeFile(zoomPath, imageOf(zoomReply.reply).bytes);
  const sourcePerPoint = meta.sourcePixelWidth / meta.bounds.width;
  check(
    "zoom returns the region at full density from the same capture",
    zoomMeta.captureId === meta.captureId &&
      zoomMeta.pixelWidth === zoomMeta.sourceRegion.width &&
      Math.abs(zoomMeta.pixelsPerPoint - sourcePerPoint) < 0.05 &&
      zoomMeta.pixelWidth > zoomRegion.width &&
      zoomMeta.actedSince === false,
    { zoomMeta, sourcePerPoint },
  );
  check(
    "OCR reads Increment in the zoom",
    ocr(zoomPath).some((line) => line.text.includes("Increment")),
    ocr(zoomPath),
  );
  const pointZoom = await ok(after, "macos_zoom", {
    region: button.bounds,
    windowId,
  });
  const pointMeta = metaOf<ZoomMeta>(pointZoom);
  check(
    "a screen-point region maps to the same window rectangle",
    Math.abs(pointMeta.region.x - button.bounds.x) <= 1 &&
      Math.abs(pointMeta.region.width - button.bounds.width) <= 1,
    { pointMeta, bounds: button.bounds },
  );
  const both = await fails(after, "macos_zoom", {
    region: button.bounds,
    imageRegion: zoomRegion,
  });
  const outside = await fails(after, "macos_zoom", {
    imageRegion: { x: 50000, y: 50000, width: 10, height: 10 },
  });
  const otherWindow = await fails(after, "macos_zoom", {
    imageRegion: zoomRegion,
    windowId: 2147483647,
  });
  check(
    "zoom refuses ambiguous, outside and other-window requests",
    both.code === "invalid_input" &&
      outside.code === "invalid_region" &&
      otherWindow.code === "capture_mismatch",
    { both, outside, otherWindow },
  );

  // Clicking a pixel read off the scaled image goes through the native coordinate path.
  const statusLabel = lines.find((line) => line.text.startsWith("Clicks"));
  assert.ok(statusLabel, "the captured Clicks label was located");
  const statusRegion = {
    x: statusLabel.box.x - margin,
    y: statusLabel.box.y - margin,
    width: statusLabel.box.width + 6 * margin,
    height: statusLabel.box.height + 2 * margin,
  };
  const beforeActionZoom = imageOf(
    await ok(after, "macos_zoom", { imageRegion: statusRegion }),
  ).bytes;
  await writeFile(
    resolve(dir, "after-zoom-before-action.png"),
    beforeActionZoom,
  );
  const clicksBefore = (await fixtureState()).clicks;
  await ok(after, "macos_click", {
    observationId: foundData.observationId,
    x: meta.bounds.x + ocrX / meta.pixelsPerPoint,
    y: meta.bounds.y + ocrY / meta.pixelsPerPoint,
  });
  await until(
    fixtureState,
    (value) => value.clicks === clicksBefore + 1,
    "click at an OCR pixel of the scaled screenshot",
  );
  check("a click at a scaled-screenshot pixel presses that button", true);

  // The zoom still shows the stored capture after the action, and says so.
  if (statusLabel) {
    const stale = await ok(after, "macos_zoom", { imageRegion: statusRegion });
    const staleMeta = metaOf<ZoomMeta>(stale);
    const stalePath = resolve(dir, "after-zoom-stale.png");
    await writeFile(stalePath, imageOf(stale).bytes);
    const staleText = ocr(stalePath)
      .map((line) => line.text)
      .join(" ");
    // Exact retained pixels are the contract. Vision can read "0" as "O" even at full density;
    // keep OCR as diagnostic evidence, and require byte-identical PNGs before/after the click.
    check(
      "zoom after an action shows the old pixels and reports actedSince",
      staleMeta.actedSince === true &&
        staleMeta.captureId === meta.captureId &&
        imageOf(stale).bytes.equals(beforeActionZoom),
      { staleMeta, staleText, scaledOcr: statusLabel.text, clicksBefore },
    );
  }

  // cua: same default space, coordinate click, readText in that space, zoom, jpeg, refusal.
  await ok(after, "js", {
    code: `var perception = await cua.getApp(${JSON.stringify(app)});`,
  });
  const cuaSize = JSON.parse(
    jsOutput(
      await ok(after, "js", {
        code: "var shot = Buffer.from(await perception.getScreenshot({emit:false})); nodeRepl.write(JSON.stringify({width: shot.readUInt32BE(16), height: shot.readUInt32BE(20)}));",
      }),
    ),
  ) as { width: number; height: number };
  check(
    "cua getScreenshot uses the same default size",
    cuaSize.width === meta.pixelWidth && cuaSize.height === meta.pixelHeight,
    { cuaSize, meta },
  );
  const readText = JSON.parse(
    jsOutput(
      await ok(after, "js", {
        code: "var text = await perception.readText({emit:false}); nodeRepl.write(JSON.stringify(text.lines.filter((line) => line.text === 'Increment').map((line) => line.center)));",
      }),
    ),
  ) as [number, number][];
  check(
    "cua readText reports text in the screenshot's scaled pixels",
    readText.length === 1 &&
      Math.abs(readText[0][0] - ocrX) < 10 &&
      Math.abs(readText[0][1] - ocrY) < 10,
    { readText, ocr: [ocrX, ocrY] },
  );
  const cuaClicks = (await fixtureState()).clicks;
  await ok(after, "js", {
    code: `await perception.getScreenshot({emit:false}); await perception.click([${ocrX}, ${ocrY}]); await perception.getAXState({emit:false});`,
  });
  return { found, zoomRegion, zoomMeta, cuaClicks };
}
