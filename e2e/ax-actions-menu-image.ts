import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { decodePng } from "./batch-support.js";

export async function menuImage(
  context: Pick<
    typeof import("./ax-actions.js"),
    "connectSession" | "app" | "state" | "until" | "dir"
  >,
) {
  const { connectSession, app, state, until, dir } = context;
  const session = await connectSession("native-menu-image", {
    MACOS_COMPUTER_USE_TOOL_PROFILE: "full",
    MACOS_COMPUTER_USE_IMAGE_OUTPUT: "inline",
    MACOS_COMPUTER_USE_STRUCTURED_CONTENT: "on",
  });
  try {
    const observed = await session.callTool({
      name: "macos_observe",
      arguments: { app: app(), format: "json" },
    });
    assert.notEqual(observed.isError, true);
    const invocations = async () =>
      (await state()).invocations.filter((row) => row.name === "nested");
    const before = (await invocations()).length;
    const result = await session.callTool({
      name: "macos_menu",
      arguments: {
        action: "invoke",
        app: app(),
        path: ["Actions", "More", "Nested Command"],
        includeScreenshot: true,
      },
    });
    assert.notEqual(
      result.isError,
      true,
      JSON.stringify(result.structuredContent),
    );
    const metadata = result.structuredContent as
      | {
          ok: boolean;
          data: {
            dispatched: boolean;
            observationId: string;
            screenshot: {
              captureId: string;
              pixelWidth: number;
              pixelHeight: number;
              contentIndex: number;
            };
          };
        }
      | undefined;
    assert.equal(metadata?.ok, true);
    assert.ok(metadata?.data.dispatched);
    const { observationId, screenshot } = metadata.data;
    assert.match(observationId, /^[0-9a-f-]{36}$/);
    assert.match(screenshot.captureId, /^[0-9a-f-]{36}$/);
    assert.notEqual(screenshot.captureId, observationId);
    const images = result.content.filter((item) => item.type === "image");
    assert.equal(images.length, 1);
    const block = result.content[screenshot.contentIndex];
    assert.ok(
      block?.type === "image",
      "screenshot contentIndex refers to its image",
    );
    assert.equal(block.mimeType, "image/png");
    const bytes = Buffer.from(block.data, "base64");
    assert.equal(bytes.subarray(0, 8).toString("hex"), "89504e470d0a1a0a");
    const png = decodePng(bytes);
    assert.equal(png.width, screenshot.pixelWidth);
    assert.equal(png.height, screenshot.pixelHeight);
    await until(
      invocations,
      (rows) => rows.length >= before + 1,
      "menu screenshot action delivered",
    );
    await Bun.sleep(250);
    const after = await invocations();
    assert.equal(
      after.length,
      before + 1,
      "menu action delivered exactly once",
    );
    assert.equal(after.at(-1)?.active, false);
    const artifact = resolve(dir, "menu-action.png");
    await writeFile(artifact, bytes);
    return {
      artifact,
      observationId,
      screenshot,
      invocations: after.length - before,
    };
  } finally {
    await session.close();
  }
}
