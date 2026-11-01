import type { Client } from "@modelcontextprotocol/client";
import type { Content, ImageMeta, Structured } from "./perception.js";
export async function phase5(suiteContext: {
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
  gridWindow: number;
  textOf: typeof import("./perception.js").textOf;
  check: typeof import("./perception.js").check;
  command: typeof import("./perception.js").command;
  common: typeof import("./perception.js").common;
  windowId: number;
  metaOf: typeof import("./perception.js").metaOf;
  measure: typeof import("./perception.js").measure;
  legacy: { maxLongEdge: number; maxPixels: number };
  status: typeof import("./perception.js").status;
}) {
  const {
    ok,
    after,
    app,
    gridWindow,
    textOf,
    check,
    command,
    common,
    windowId,
    metaOf,
    measure,
    legacy,
  } = suiteContext;

  try {
    const grid = await ok(after, "macos_observe", {
      app,
      windowId: gridWindow,
    });
    const data = grid.structured?.data as unknown as {
      truncated: boolean;
      elements: {
        elementId: string;
        role: string;
        title?: string;
        parent?: string;
      }[];
    };
    const elements = data.elements;
    const table = elements.find((item) => item.role === "AXTable");
    const cells = elements.filter((item) => item.parent === table?.elementId);
    const afterGrid = elements.findIndex(
      (item) => item.role === "AXButton" && item.title === "After Grid",
    );
    const lastCell = Math.max(...cells.map((cell) => elements.indexOf(cell)));
    const lines = textOf(grid).split("\n");
    const buttonLine =
      lines.find((line) => line.includes('"After Grid"')) ?? "";
    const tableLine = lines.find((line) => line.includes("AXTable")) ?? "";
    const indent = (line: string) => line.length - line.trimStart().length;
    check(
      "a 600-cell grid leaves room for the controls after it, in tree order",
      afterGrid > lastCell &&
        cells.length >= 150 &&
        data.truncated === true &&
        buttonLine !== "" &&
        indent(buttonLine) === indent(tableLine),
      {
        cells: cells.length,
        afterGrid,
        lastCell,
        truncated: data.truncated,
        buttonLine,
        tableLine,
      },
    );

    const repeated = await ok(after, "macos_observe", {
      app,
      windowId: gridWindow,
    });
    const again = repeated.structured?.data as unknown as typeof data;
    const againTable = again.elements.find((item) => item.role === "AXTable");
    const againCells = again.elements.filter(
      (item) => item.parent === againTable?.elementId,
    );
    const againButton = again.elements.find(
      (item) => item.role === "AXButton" && item.title === "After Grid",
    );
    check(
      "wide-tree reads preserve IDs, parent links and cell order",
      !!table &&
        !!againButton &&
        againTable?.elementId === table.elementId &&
        againButton.elementId === elements[afterGrid]?.elementId &&
        JSON.stringify(cells.slice(0, 150).map((item) => item.elementId)) ===
          JSON.stringify(
            againCells.slice(0, 150).map((item) => item.elementId),
          ) &&
        againCells.length >= 150 &&
        again.elements.indexOf(againButton) >
          Math.max(...againCells.map((item) => again.elements.indexOf(item))),
      { firstCells: cells.length, repeatedCells: againCells.length },
    );

    const full = await ok(after, "macos_observe", {
      app,
      windowId: gridWindow,
      limit: 2000,
      depth: 30,
    });
    const fullData = full.structured?.data as unknown as typeof data;
    const fullTable = fullData.elements.find((item) => item.role === "AXTable");
    const fullCells = fullData.elements.filter(
      (item) => item.parent === fullTable?.elementId,
    );
    check(
      "a high-limit wide-tree read includes every cell and is complete",
      fullData.truncated === false &&
        fullTable?.elementId === table?.elementId &&
        fullCells.length === 600 &&
        JSON.stringify(
          fullCells.slice(0, 150).map((item) => item.elementId),
        ) === JSON.stringify(cells.slice(0, 150).map((item) => item.elementId)),
      { cells: fullCells.length, truncated: fullData.truncated },
    );
  } finally {
    await command("closegrid");
  }

  // A large window: the default stays within the limits while the source exceeds them.
  await command("resize 1280 800");
  await Bun.sleep(800);
  await common(after, "after", "large");
  const large = await ok(after, "macos_screenshot", { app, windowId });
  const largeMeta = metaOf<ImageMeta>(large);
  check(
    "a large window is downscaled to the default limits",
    largeMeta.sourcePixelWidth * largeMeta.sourcePixelHeight > 1150000 &&
      largeMeta.pixelWidth * largeMeta.pixelHeight <= 1150000 &&
      Math.max(largeMeta.pixelWidth, largeMeta.pixelHeight) <= 1568,
    largeMeta,
  );
  await measure(
    after,
    "after",
    "screenshot large, full density",
    "macos_screenshot",
    { app, windowId, ...legacy },
  );
  await measure(
    after,
    "after",
    "screenshot large, jpeg 80",
    "macos_screenshot",
    { app, windowId, format: "jpeg" },
  );
  await command("resize 680 640");
  await Bun.sleep(800);
  suiteContext.status = "passed";
}
