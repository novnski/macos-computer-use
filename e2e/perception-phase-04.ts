import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import type { Client } from "@modelcontextprotocol/client";
import { isInteractive } from "./fixtures/perception-baseline.js";
import { validateImage } from "./image-validate.js";
import type {
  Content,
  Observation,
  Reply,
  Row,
  Structured,
} from "./perception.js";
export async function phase4(suiteContext: {
  until: typeof import("./perception.js").until;
  fixtureState: typeof import("./perception.js").fixtureState;
  check: typeof import("./perception.js").check;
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
  dir: typeof import("./perception.js").dir;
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
    check,
    ok,
    after,
    dir,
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
  const idMatch = text.match(/\[([^\]\s]+)\] AXButton "Increment"/);
  const structuredButton = textReply.state.elements.find(
    (element) => element.role === "AXButton" && element.title === "Increment",
  );
  check(
    "text observation lists the button with its id and the observationId",
    !!idMatch &&
      idMatch[1] === structuredButton?.elementId &&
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
  const ocrData = ocrObserve.structured?.data?.ocr as
    | { lines: { id: string; text: string }[] }
    | undefined;
  const ocrButton = ocrData?.lines.find((line) => line.text === "Increment");
  check(
    "text form includes OCR lines with click ids",
    /OCR .*\n\[t[^\]]+\] @/.test(textOf(ocrObserve)) &&
      !!ocrButton &&
      textOf(ocrObserve).includes(`[${ocrButton.id}]`) &&
      textOf(ocrObserve).includes('"Increment"') &&
      !ocrObserve.content.some((item) => item.type === "image"),
    textOf(ocrObserve).slice(-600),
  );

  const jsonOcrImage = await ok(after, "macos_observe", {
    app,
    format: "json",
    text: "ocr",
    includeScreenshot: true,
  });
  const jsonOcrData = JSON.parse(textOf(jsonOcrImage)) as {
    data: {
      observationId: string;
      ocr: { lines: { id: string; text: string }[] };
      screenshot: { windowId: number; pixelWidth: number; pixelHeight: number };
    };
  };
  const jsonImage = validateImage(imageOf(jsonOcrImage).bytes);
  check(
    "JSON paired OCR retains its real image and the same structured capture",
    jsonOcrData.data.observationId ===
      jsonOcrImage.structured?.data?.observationId &&
      jsonOcrData.data.ocr.lines.some((line) => line.text === "Increment") &&
      jsonOcrData.data.screenshot.pixelWidth === jsonImage.width &&
      jsonOcrData.data.screenshot.pixelHeight === jsonImage.height &&
      jsonOcrData.data.screenshot.windowId ===
        (jsonOcrImage.structured?.data?.screenshot as { windowId?: number })
          ?.windowId,
    { screenshot: jsonOcrData.data.screenshot, image: jsonImage },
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
    observation?: {
      observationId?: string;
      elements?: { elementId?: string; role?: string; title?: string }[];
    };
  };
  check(
    "macos_wait returns its observation in text form, full JSON in structuredContent",
    textOf(waitReply).includes("\nobservation:\n") &&
      textOf(waitReply).includes('AXButton "Increment"') &&
      textOf(waitReply).includes(
        `observationId=${waitData.observation?.observationId}`,
      ) &&
      (waitData.observation?.elements?.length ?? 0) > 0 &&
      (waited?.contentTextBytes ?? Infinity) < (waited?.structuredBytes ?? 0),
    { text: textOf(waitReply).slice(0, 300), waited },
  );
  const waitJson = await ok(after, "macos_wait", {
    app,
    conditions: [
      {
        kind: "element",
        state: "appears",
        match: { role: "AXButton", title: "Increment" },
      },
    ],
    timeoutMs: 3000,
    format: "json",
  });
  const waitJsonText = JSON.parse(textOf(waitJson)) as {
    data: {
      observation?: {
        observationId?: string;
        elements?: { elementId?: string; role?: string; depth?: number }[];
      };
    };
  };
  const waitJsonFull = waitJson.structured?.data?.observation as
    | { observationId?: string; elements?: { depth?: number }[] }
    | undefined;
  check(
    "wait JSON compacts text while preserving the same full observation",
    !!waitJsonText.data.observation?.observationId &&
      waitJsonText.data.observation.observationId ===
        waitJsonFull?.observationId &&
      (waitJsonText.data.observation.elements?.length ?? 0) > 0 &&
      waitJsonText.data.observation.elements?.every(
        (element) => !("depth" in element),
      ) === true &&
      waitJsonFull?.elements?.every((element) => "depth" in element) === true,
    {
      compact: waitJsonText.data.observation?.elements?.length,
      full: waitJsonFull?.elements?.length,
    },
  );
  const waitWithoutObservation = await ok(after, "macos_wait", {
    app,
    conditions: [
      {
        kind: "element",
        state: "appears",
        match: { role: "AXButton", title: "Increment" },
      },
    ],
    timeoutMs: 3000,
    observe: false,
  });
  const skippedWait = JSON.parse(textOf(waitWithoutObservation)) as {
    data: { observation?: unknown; observationSkipped?: string };
  };
  check(
    "wait without observation keeps its explicit skipped status",
    skippedWait.data.observation == null &&
      skippedWait.data.observationSkipped === "observe_false" &&
      !textOf(waitWithoutObservation).includes("\nobservation:\n"),
    skippedWait.data,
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
  const literalOcr = await ok(after, "macos_find", { app, text: "ocr" });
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
      literalOcr.structured?.data?.ocr === undefined &&
      !literalOcr.content.some((item) => item.type === "image") &&
      (noCriteria.code === undefined || noCriteria.code === "invalid_input"),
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
