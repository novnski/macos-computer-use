import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import type { Client } from "@modelcontextprotocol/client";
import { validateImage } from "../src/images.js";
import { isInteractive } from "./fixtures/perception-baseline.js";
import type {
  Content,
  Observation,
  Reply,
  Row,
  Structured,
  ZoomMeta,
} from "./perception.js";
export async function phase4(suiteContext: {
  until: typeof import("./perception.js").until;
  fixtureState: typeof import("./perception.js").fixtureState;
  cuaClicks: number;
  check: typeof import("./perception.js").check;
  jsOutput: typeof import("./perception.js").jsOutput;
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
  zoomRegion: { x: number; y: number; width: number; height: number };
  dir: typeof import("./perception.js").dir;
  zoomMeta: ZoomMeta;
  ocr: typeof import("./perception.js").ocr;
  observe: typeof import("./perception.js").observe;
  textOf: typeof import("./perception.js").textOf;
  interactive: { reply: Reply; row: Row };
  json: { reply: Reply; row: Row };
  found: {
    content: Content[];
    structured: Structured | undefined;
    isError: boolean;
    ms: number;
  };
  app: typeof import("./perception.js").app;
  imageOf: typeof import("./perception.js").imageOf;
  rows: typeof import("./perception.js").rows;
  fails: typeof import("./perception.js").fails;
  command: typeof import("./perception.js").command;
}) {
  const {
    until,
    fixtureState,
    cuaClicks,
    check,
    jsOutput,
    ok,
    after,
    zoomRegion,
    dir,
    zoomMeta,
    ocr,
    observe,
    textOf,
    interactive,
    json,
    found,
    app,
    imageOf,
    rows,
    fails,
    command,
  } = suiteContext;

  await until(
    fixtureState,
    (value) => value.clicks === cuaClicks + 1,
    "cua click at a scaled-screenshot pixel",
  );
  check("cua click([x,y]) maps scaled pixels to the button", true);
  const cuaZoom = Buffer.from(
    jsOutput(
      await ok(after, "js", {
        code: `await perception.getScreenshot({emit:false}); var zoomed = await perception.zoom([${zoomRegion.x}, ${zoomRegion.y}, ${zoomRegion.width}, ${zoomRegion.height}], {emit:false}); nodeRepl.write(Buffer.from(zoomed).toString("base64"));`,
      }),
    ),
    "base64",
  );
  const cuaZoomPath = resolve(dir, "after-cua-zoom.png");
  await writeFile(cuaZoomPath, cuaZoom);
  check(
    "cua zoom returns the full-density region",
    validateImage(cuaZoom).width === zoomMeta.pixelWidth &&
      ocr(cuaZoomPath).some((line) => line.text.includes("Increment")),
    validateImage(cuaZoom),
  );
  const cuaJpeg = jsOutput(
    await ok(after, "js", {
      code: `var j = Buffer.from(await perception.getScreenshot({emit:false, format:"jpeg"})); nodeRepl.write(j.subarray(0, 2).toString("hex"));`,
    }),
  );
  const cuaBad = await after.call("js", {
    code: "await perception.getScreenshot({emit:false, maxLongEdge: 10});",
  });
  check(
    "cua passes jpeg through and refuses invalid options",
    cuaJpeg === "ffd8" &&
      JSON.stringify(cuaBad.content).includes("maxLongEdge"),
    { cuaJpeg, cuaBad: cuaBad.content },
  );

  // Compact observations: text ids are real targets; structuredContent keeps the full JSON.
  const textReply = await observe(after);
  const text = textOf(textReply.reply);
  await writeFile(resolve(dir, "observe-text.txt"), `${text}\n`);
  await writeFile(
    resolve(dir, "observe-interactive.txt"),
    `${textOf(interactive.reply)}\n`,
  );
  await writeFile(resolve(dir, "observe-json.json"), textOf(json.reply));
  await writeFile(resolve(dir, "find.txt"), `${textOf(found)}\n`);
  const idMatch = text.match(/\[(\d+)\] AXButton "Increment"/);
  check(
    "text observation lists the button with its id and the observationId",
    !!idMatch &&
      text.includes(`observationId=${textReply.state.observationId}`) &&
      textReply.state.elements.every(
        (element) => "depth" in element && "secure" in element,
      ),
    text.slice(0, 600),
  );
  assert.ok(idMatch);
  const idClicks = (await fixtureState()).clicks;
  await ok(after, "macos_click", {
    observationId: textReply.state.observationId,
    elementId: idMatch[1],
  });
  await until(
    fixtureState,
    (value) => value.clicks === idClicks + 1,
    "click by an id read from the text form",
  );
  const interactiveText = textOf(interactive.reply);
  const interactiveElements =
    (interactive.reply.structured?.data as unknown as Observation | undefined)
      ?.elements ?? [];
  check(
    "interactive filter keeps controls and drops static text",
    !interactiveText.includes("AXStaticText") &&
      interactiveText.includes('AXButton "Increment"') &&
      interactiveElements.every((element) => isInteractive(element)) &&
      interactiveElements.length < textReply.state.elements.length,
    { shown: interactiveElements.length, all: textReply.state.elements.length },
  );
  const compact = JSON.parse(textOf(json.reply)) as {
    data: { elements: Record<string, unknown>[] };
  };
  check(
    "json form omits default-valued fields",
    compact.data.elements.every(
      (element) =>
        !("depth" in element) &&
        element.secure !== false &&
        element.description !== "" &&
        element.enabled !== true,
    ) && compact.data.elements.some((element) => element.secure === true),
    compact.data.elements.slice(0, 5),
  );
  const paired = await ok(after, "macos_observe", {
    app,
    includeScreenshot: true,
    image: { maxLongEdge: 800, format: "jpeg" },
  });
  const pairedInfo = validateImage(imageOf(paired).bytes);
  check(
    "observe includeScreenshot honours image options and describes the image",
    pairedInfo.mimeType === "image/jpeg" &&
      Math.max(pairedInfo.width, pairedInfo.height) <= 800 &&
      textOf(paired).includes("screenshot window"),
    { pairedInfo, text: textOf(paired).slice(0, 400) },
  );
  const ocrObserve = await ok(after, "macos_observe", { app, text: "ocr" });
  check(
    "text form includes OCR lines with click ids",
    /OCR .*\n\[t[^\]]+\] @/.test(textOf(ocrObserve)) &&
      textOf(ocrObserve).includes('"Increment"'),
    textOf(ocrObserve).slice(-600),
  );

  const waited = rows.find(
    (row) => row.build === "after" && row.step === "wait with observation",
  );
  const waitReply = await ok(after, "macos_wait", {
    app,
    conditions: [
      {
        kind: "element",
        state: "appears",
        match: { role: "AXButton", title: "Increment" },
      },
    ],
    timeoutMs: 3000,
  });
  const waitData = waitReply.structured?.data as {
    observation?: { elements?: unknown[] };
  };
  check(
    "macos_wait returns its observation in text form, full JSON in structuredContent",
    textOf(waitReply).includes("\nobservation:\n") &&
      textOf(waitReply).includes('AXButton "Increment"') &&
      (waitData.observation?.elements?.length ?? 0) > 0 &&
      (waited?.contentTextBytes ?? Infinity) < (waited?.structuredBytes ?? 0),
    { text: textOf(waitReply).slice(0, 300), waited },
  );

  // Find: substring, limits, no match, no criteria.
  const statusFind = await ok(after, "macos_find", { app, text: "clicks:" });
  const manyButtons = await ok(after, "macos_find", {
    app,
    role: "AXButton",
    limit: 1,
  });
  const nothing = await ok(after, "macos_find", {
    app,
    title: "zz-no-such-control",
  });
  const noCriteria = await fails(after, "macos_find", { app });
  const statusData = statusFind.structured?.data as { total: number };
  const manyData = manyButtons.structured?.data as {
    total: number;
    matches: unknown[];
  };
  const nothingData = nothing.structured?.data as {
    total: number;
    observationId: string;
  };
  check(
    "find matches substrings, honours limit, reports no match as a result",
    statusData.total >= 1 &&
      manyData.total > 1 &&
      manyData.matches.length === 1 &&
      nothingData.total === 0 &&
      typeof nothingData.observationId === "string" &&
      noCriteria.code === undefined,
    { statusData, manyData, nothingData, noCriteria },
  );

  // A spreadsheet-sized container is read to 150 children first, so the rest of the window fits
  // in the limit (OSWorld 1334ca3e: Calc's cells hid its status bar); rows stay in tree order.
  await command("gridwindow");
  const gridWindow = (
    (await until(
      fixtureState,
      (value) => Number((value as { gridWindow?: number }).gridWindow) > 0,
      "grid window",
    )) as unknown as { gridWindow: number }
  ).gridWindow;
  return { gridWindow };
}
