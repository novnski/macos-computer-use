import { writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import type { Box, Ocr, TextRead } from "./ocr.js";
export async function phase2(suiteContext: {
  summary: typeof import("./ocr.js").summary;
  major: number;
  structure:
    | {
        available: boolean;
        engine?: string;
        paragraphs?: { text: string; lineIds: string[] }[];
        lists?: { items: { text: string; lineIds: string[] }[] }[];
        tables?: {
          rowCount: number;
          columnCount: number;
          cells: { row: number; column: number; text: string }[];
        }[];
        title?: { text: string };
        error?: string;
      }
    | undefined;
  fellBack: boolean;
  check: typeof import("./ocr.js").check;
  normalize: typeof import("./ocr.js").normalize;
  similarity: typeof import("./ocr.js").similarity;
  item: (key: string) => { key: string; text: string; rect: Box };
  client: typeof import("./ocr.js").client;
  app: string;
  ocr: Ocr;
  dir: typeof import("./ocr.js").dir;
  call: typeof import("./ocr.js").call;
  accuracy: typeof import("./ocr.js").accuracy;
  items: { key: string; text: string; rect: Box }[];
  centre: typeof import("./ocr.js").centre;
  refused: typeof import("./ocr.js").refused;
}) {
  const {
    summary,
    major,
    structure,
    fellBack,
    check,
    normalize,
    similarity,
    item,
    client,
    app,
    ocr,
    dir,
    call,
    accuracy,
    items,
    centre,
    refused,
  } = suiteContext;

  summary.structure = {
    macOS: major,
    available: structure?.available,
    paragraphs: structure?.paragraphs?.length,
    lists: structure?.lists?.map((list) =>
      list.items.map((entry) => entry.text),
    ),
    tables: structure?.tables?.map((table) => ({
      rows: table.rowCount,
      columns: table.columnCount,
      cells: table.cells.map(
        (cell) => `${cell.row},${cell.column}:${cell.text}`,
      ),
    })),
    title: structure?.title?.text,
    error: structure?.error,
  };
  const nativeLayout = structure?.engine === "rust_vision_layout";
  if (major >= 26 && fellBack && !nativeLayout)
    check(
      "document structure degrades to flat lines where Vision cannot run it",
      structure?.available === false && typeof structure?.error === "string",
      summary.structure,
    );
  else if (major >= 26 || nativeLayout) {
    check(
      nativeLayout
        ? "native Rust document layout remains available after fast fallback and on supported macOS"
        : "document structure is available on macOS 26+",
      structure?.available === true,
      structure?.error,
    );
    const table = structure?.tables?.find((entry) =>
      entry.cells.some((cell) => normalize(cell.text) === "1204"),
    );
    check(
      "document table recovers the drawn grid",
      Boolean(
        table &&
          table.rowCount === 4 &&
          table.columnCount === 3 &&
          table.cells.some(
            (cell) =>
              cell.row === 1 &&
              cell.column === 1 &&
              normalize(cell.text) === "1204",
          ) &&
          table.cells.some(
            (cell) =>
              cell.row === 3 &&
              cell.column === 2 &&
              normalize(cell.text) === "9.75",
          ),
      ),
      summary.structure,
    );
    check(
      "document paragraphs include the wrapped paragraph and link line ids",
      Boolean(
        structure?.paragraphs?.some(
          (paragraph) =>
            similarity(
              normalize(paragraph.text),
              normalize(item("paragraph").text),
            ) > 0.9 && paragraph.lineIds.length >= 2,
        ),
      ),
      structure?.paragraphs?.map((paragraph) => [
        paragraph.text,
        paragraph.lineIds.length,
      ]),
    );
    summary.structureListDetected = Boolean(
      structure?.lists?.some((list) =>
        list.items.some((entry) =>
          entry.text.includes("Ship the canvas build"),
        ),
      ),
    );
  } else
    check(
      "document structure reports unavailable below macOS 26",
      structure?.available === false,
      structure,
    );

  // 3. Screenshot + overlay artifact of what OCR saw.
  const shot = await client.callTool({
    name: "macos_screenshot",
    arguments: { app, windowId: ocr.capture.windowId },
  });
  const image = shot.content.find((entry) => entry.type === "image") as
    | { data: string }
    | undefined;
  if (image) {
    await writeFile(
      resolve(dir, "fixture.png"),
      Buffer.from(image.data, "base64"),
    );
    const scale = ocr.capture.scale;
    const rects = ocr.lines
      .map((line) => {
        const x = (line.bounds.x - ocr.capture.bounds.x) * scale;
        const y = (line.bounds.y - ocr.capture.bounds.y) * scale;
        return `<rect x="${x}" y="${y}" width="${line.bounds.width * scale}" height="${line.bounds.height * scale}" fill="none" stroke="#e0218a" stroke-width="2"><title>${line.id} ${line.text.replace(/[<&"]/g, "")} (${line.confidence})</title></rect>`;
      })
      .join("\n");
    await writeFile(
      resolve(dir, "ocr-overlay.svg"),
      `<svg xmlns="http://www.w3.org/2000/svg" width="${ocr.capture.pixelWidth}" height="${ocr.capture.pixelHeight}"><image href="fixture.png" width="${ocr.capture.pixelWidth}" height="${ocr.capture.pixelHeight}"/>\n${rects}\n</svg>\n`,
    );
  }

  // 4. Fast level, region crop and language hints.
  const fast = (await call("macos_read_text", { app, level: "fast" }))
    .data as unknown as TextRead;
  const fastRows = accuracy(fast.ocr, items);
  summary.fast = {
    found: fastRows.filter((row) => row.found).length,
    exact: fastRows.filter((row) => row.exact).length,
    total: fastRows.length,
    supportedLanguages: fast.ocr.supportedLanguages,
    rows: fastRows.map((row) => ({
      key: row.key,
      found: row.found,
      recognized: row.recognized,
    })),
  };
  check(
    "fast level recognizes most strings",
    fastRows.filter((row) => row.found).length >= fastRows.length * 0.6,
    summary.fast,
  );
  summary.accurateLanguages = ocr.supportedLanguages;
  const cells = items.filter((entry) => entry.key.startsWith("cell-"));
  const left = Math.min(...cells.map((cell) => cell.rect.x)) - 8;
  const top = Math.min(...cells.map((cell) => cell.rect.y)) - 8;
  const region = {
    x: left,
    y: top,
    width:
      Math.max(...cells.map((cell) => cell.rect.x + cell.rect.width)) -
      left +
      8,
    height:
      Math.max(...cells.map((cell) => cell.rect.y + cell.rect.height)) -
      top +
      8,
  };
  const cropped = (
    await call("macos_read_text", { app, region, includeWords: true })
  ).data as unknown as TextRead;
  const inside = (box: Box) =>
    centre(box).x >= region.x - 1 &&
    centre(box).x <= region.x + region.width + 1 &&
    centre(box).y >= region.y - 1 &&
    centre(box).y <= region.y + region.height + 1;
  const croppedText = normalize(
    cropped.ocr.lines.map((line) => line.text).join(" "),
  );
  const fullWords = ocr.lines.flatMap((line) => line.words ?? []);
  const shifts = cropped.ocr.lines
    .flatMap((line) => line.words ?? [])
    .flatMap((word) => {
      const same = fullWords.find((other) => other.text === word.text);
      return same
        ? [
            Math.max(
              Math.abs(centre(same.bounds).x - centre(word.bounds).x),
              Math.abs(centre(same.bounds).y - centre(word.bounds).y),
            ),
          ]
        : [];
    });
  summary.region = {
    region,
    lines: cropped.ocr.lines.map((line) => line.text),
    maxShiftVsFullRead: Math.max(0, ...shifts),
  };
  check(
    "region crop returns only text inside the region",
    cropped.ocr.lines.length > 0 &&
      cropped.ocr.lines.every((line) => inside(line.bounds)),
    summary.region,
  );
  check(
    "region crop finds every table cell",
    cells.every((cell) => croppedText.includes(normalize(cell.text))),
    croppedText,
  );
  check(
    "region crop coordinates agree with the full read",
    // Vision's boxes vary by a few points between reads, more on a 1x display (fixtures open on
    // the display without the pointer); a mapping error would be off by tens of points.
    shifts.length > 0 && Math.max(...shifts) <= 4,
    shifts,
  );
  const german = await call("macos_read_text", {
    app,
    languages: ["de"],
    languageCorrection: false,
  });
  check(
    "language hint resolves to a supported locale",
    ((german.data as unknown as TextRead).ocr.languages[0] ?? "").startsWith(
      "de",
    ),
    (german.data as unknown as TextRead).ocr.languages,
  );
  const unsupported = await refused(
    "unsupported language is refused",
    "macos_read_text",
    { app, languages: ["xx-YY"] },
    "unsupported_language",
  );
  check(
    "unsupported language error lists supported languages",
    /Supported: .*en-US/.test(unsupported?.message ?? ""),
    unsupported,
  );
  await refused(
    "region outside the window is refused",
    "macos_read_text",
    { app, region: { x: -50000, y: -50000, width: 10, height: 10 } },
    "invalid_region",
  );
}
