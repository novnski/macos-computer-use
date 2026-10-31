import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import type { Client } from "@modelcontextprotocol/client";
import { buildCaptureFixture } from "./rust-capture-fixture.js";
import { type CaptureFixture, eventually } from "./rust-capture-readiness.js";

type Box = { x: number; y: number; width: number; height: number };
type Cell = {
  row: number;
  column: number;
  rowSpan: number;
  columnSpan: number;
  text: string;
  lineIds: string[];
  bounds: Box;
  confidence: number;
  evidence: string;
};
type Structure = {
  available: boolean;
  engine: string;
  paragraphs: { text: string; lineIds: string[] }[];
  lists: { items: { marker: string; text: string }[] }[];
  tables: {
    rowCount: number;
    columnCount: number;
    cells: Cell[];
    bounds: Box;
  }[];
  ambiguousRegions: { reason: string; bounds: Box }[];
};
const normalized = (text: string) =>
  text
    .toLowerCase()
    .replace(/[^a-z0-9.]+/g, " ")
    .trim();
export async function documentLayoutEvidence(
  client: Client,
  root: string,
  privateDirectory: string,
  artifact: string,
  fixtures: CaptureFixture[],
) {
  const fixture = await buildCaptureFixture(
    root,
    privateDirectory,
    fixtures,
    "Native Document Layout",
    "dev.novnski.macos-computer-use.document-layout",
    "e2e/DocumentLayoutFixture.swift",
  );
  const readState = async () =>
    JSON.parse(await readFile(fixture.state, "utf8")) as {
      pid: number;
      windowNumber: number;
      windowIds: number[];
      source: string;
      regions: { kind: string; text?: string; table?: string; rect: Box }[];
    };
  await eventually(
    async () => (await readState()).regions?.length > 15,
    "Native document geometry did not publish",
  );
  const native = await readState();
  assert.equal(native.source, "appkit_view_to_screen");
  assert.equal(native.windowIds.length, 2);
  for (const windowId of native.windowIds) {
    const selected = await client.callTool({
      name: "macos_observe",
      arguments: { app: fixture.bundle, windowId, format: "json", limit: 1 },
    });
    assert.notEqual(selected.isError, true, JSON.stringify(selected));
    const selection = (
      selected.structuredContent as {
        data: { windows: { windowId: number }[] };
      }
    ).data;
    assert.equal(
      selection.windows[0]?.windowId,
      windowId,
      "Namedwindow was not walkedfirst under the one-node budget",
    );
  }

  const reply = await client.callTool(
    {
      name: "macos_read_text",
      arguments: {
        app: fixture.bundle,
        windowId: native.windowNumber,
        level: "fast",
        includeWords: true,
        structure: true,
        timeoutMs: 45_000,
      },
    },
    { timeout: 65_000 },
  );
  await writeFile(
    resolve(artifact, "document-layout-reply.json"),
    JSON.stringify({ native, reply }, null, 2),
  );
  assert.notEqual(reply.isError, true, JSON.stringify(reply));
  const data = (
    reply.structuredContent as { data: { ocr: { structure: Structure } } }
  ).data;
  const structure = data.ocr.structure;
  assert.equal(structure.available, true);
  assert.equal(structure.engine, "rust_vision_layout");
  const regional = structure.tables.find((table) =>
    table.cells.some((cell) => normalized(cell.text) === "1204"),
  );
  assert.ok(regional, "Observed irregular native grid was not recovered");
  assert.equal(regional.rowCount, 4);
  assert.equal(regional.columnCount, 3);
  assert.equal(
    normalized(
      regional.cells.find((cell) => cell.row === 1 && cell.column === 1)
        ?.text ?? "",
    ),
    "1204",
  );
  assert.equal(
    normalized(
      regional.cells.find((cell) => cell.row === 3 && cell.column === 2)
        ?.text ?? "",
    ),
    "9.75",
  );
  assert.equal(
    regional.cells
      .find((cell) => cell.row === 2 && cell.column === 1)
      ?.text.trim(),
    "",
    "A closed native empty cell acquired invented content",
  );
  const shipment = structure.tables.find((table) =>
    table.cells.some((cell) =>
      normalized(cell.text).includes("shipment summary"),
    ),
  );
  assert.ok(shipment, "Native merged-header table was not recovered");
  assert.equal(shipment.rowCount, 3);
  assert.equal(shipment.columnCount, 2);
  const header = shipment.cells.find(
    (cell) => cell.row === 0 && cell.column === 0,
  );
  assert.equal(header?.columnSpan, 2);
  assert.equal(header.rowSpan, 1);
  assert.ok(
    shipment.cells.every((cell) => cell.evidence === "observed_grid_borders"),
  );
  const paragraph = structure.paragraphs.find((paragraph) =>
    normalized(paragraph.text).includes("regional teams compare stock"),
  );
  assert.ok(paragraph && paragraph.lineIds.length >= 3);
  assert.match(normalized(paragraph.text), /original order/);
  assert.ok(
    structure.lists.some(
      (list) =>
        list.items.length === 2 &&
        list.items.some(
          (item) =>
            item.marker === "1." &&
            normalized(item.text).includes("inspect regional stock"),
        ),
    ),
  );
  assert.ok(
    structure.ambiguousRegions.some(
      (region) => region.reason === "incomplete_grid_outer_border",
    ),
    "An incomplete observed grid was silently treated as a complete table",
  );
  assert.ok(
    !structure.tables.some((table) =>
      table.cells.some((cell) => normalized(cell.text) === "a 17"),
    ),
    "Broken-border region acquired fabricated closed cells",
  );
  const screenshot = await client.callTool({
    name: "macos_screenshot",
    arguments: {
      app: fixture.bundle,
      windowId: native.windowNumber,
      maxLongEdge: 1400,
      maxPixels: 2_000_000,
    },
  });
  assert.notEqual(screenshot.isError, true, JSON.stringify(screenshot));
  const image = screenshot.content.find((item) => item.type === "image");
  assert.ok(image?.type === "image");
  await writeFile(
    resolve(artifact, "document-layout-native.png"),
    Buffer.from(image.data, "base64"),
  );
  await writeFile(
    resolve(artifact, "document-layout-result.json"),
    JSON.stringify(
      {
        outcome: "passed",
        native,
        structure,
        note: "Real Vision transcripts with native masked-image grid evidence; geometric inference, not Apple's document model",
      },
      null,
      2,
    ),
  );
  return {
    tables: structure.tables.length,
    paragraphs: structure.paragraphs.length,
    ambiguousRegions: structure.ambiguousRegions.length,
  };
}
