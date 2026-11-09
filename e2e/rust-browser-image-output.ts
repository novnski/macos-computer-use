// Public MCP browser/file/inline acceptance, sharing the existing real Chrome fixture harness.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmod, readFile, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import type { BrowserContext, Page } from "playwright-core";
import { pngPixel } from "../src/png-pixel.js";
import { resultText } from "./rust-js-connection.js";

export async function verifyBrowserImageOutput(
  root: string,
  env: Record<string, string>,
  url: string,
  artifact: string,
  context: BrowserContext,
) {
  assert.equal(
    process.env.MACOS_COMPUTER_USE_E2E_VM,
    "1",
    "browser image output is VM-only",
  );
  const evidence: unknown[] = [];
  const clients: Client[] = [];
  const report: Record<string, unknown> = { outcome: "failed", evidence };
  async function connect(mode: "file" | "inline") {
    const client = new Client({ name: `browser-image-${mode}`, version: "1" });
    clients.push(client);
    await client.connect(
      new StdioClientTransport({
        command: resolve(root, "dist/mcu-server"),
        env: { ...env, MACOS_COMPUTER_USE_IMAGE_OUTPUT: mode },
        stderr: "pipe",
      }),
    );
    return client;
  }
  async function cell(client: Client, code: string, refused = false) {
    const result = await client.callTool(
      { name: "js", arguments: { code, timeout_ms: 20_000 } },
      { timeout: 30_000 },
    );
    evidence.push({ code, result });
    assert.equal(result.isError === true, refused, resultText(result));
    return result;
  }
  const hash = (bytes: Uint8Array) =>
    createHash("sha256").update(bytes).digest("hex");
  try {
    const priorPages = new Set(context.pages());
    const fileClient = await connect("file");
    await cell(
      fileClient,
      `var imageBrowser=await cua.getBrowser();var imageTab=await imageBrowser.tabs.new({url:${JSON.stringify(url)}});await imageTab.playwright.waitForLoadState();`,
    );
    const fixturePage = context.pages().find((page) => !priorPages.has(page));
    assert.ok(fixturePage, "file client created a distinct fixture tab");
    await fixturePage.locator("#increment").waitFor();
    const captured = await cell(
      fileClient,
      "var publicPixels=await imageTab.getScreenshot({emit:false});await nodeRepl.emitImage(publicPixels);",
    );
    assert.equal(
      captured.content.filter((block) => block.type === "image").length,
      0,
      "file mode returns no inline image",
    );
    const files = captured.content.flatMap((block) => {
      if (block.type !== "text") return [];
      try {
        const value = JSON.parse(block.text);
        return value.imageFile
          ? [
              value.imageFile as {
                path: string;
                bytes: number;
                mimeType: string;
              },
            ]
          : [];
      } catch {
        return [];
      }
    });
    assert.equal(
      files.length,
      1,
      "one browser capture produces one output file",
    );
    const file = files[0];
    const bytes = await readFile(file.path);
    assert.equal(file.bytes, bytes.length);
    assert.equal(file.mimeType, "image/png");
    assert.ok(
      bytes
        .subarray(0, 8)
        .equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])),
    );
    const inlineClient = await connect("inline");
    const replay = await cell(
      inlineClient,
      `await nodeRepl.emitImage(${JSON.stringify(pathToFileURL(file.path).href)});`,
    );
    const image = replay.content.find((block) => block.type === "image");
    assert.ok(image);
    assert.equal(
      hash(Buffer.from(image.data, "base64")),
      hash(bytes),
      "the same public file bytes survive the final inline boundary without recapture",
    );
    const beforeClicks = await fixturePage.evaluate(
      () => (window as unknown as { count: number }).count,
    );
    let failedOutput: Awaited<ReturnType<typeof cell>>;
    await chmod(dirname(file.path), 0o500);
    try {
      failedOutput = await cell(
        fileClient,
        "await imageTab.playwright.getByRole('button',{name:'Increment',exact:true}).click();await imageTab.getScreenshot();",
        true,
      );
    } finally {
      await chmod(dirname(file.path), 0o700);
    }
    assert.match(
      resultText(failedOutput),
      /image_output_failed|do not replay/i,
    );
    assert.equal(
      await fixturePage.evaluate(
        () => (window as unknown as { count: number }).count,
      ),
      beforeClicks + 1,
      "browser click occurs once despite output failure",
    );
    report.postActionOutputFailure = {
      beforeClicks,
      afterClicks: beforeClicks + 1,
    };
    await cell(fileClient, "await imageTab.close();");
    const closed = await cell(
      fileClient,
      "await imageTab.getScreenshot();",
      true,
    );
    assert.match(resultText(closed), /closed|unknown|cancel|unavailable/i);
    // Already returned arrays are public copies. Closing the source cannot grant new input
    // authority, and must not make existing plain bytes behave like a private native handle.
    await cell(fileClient, "await nodeRepl.emitImage(publicPixels);");
    report.outcome = "passed";
    report.file = file;
    report.sha256 = hash(bytes);
  } catch (error) {
    report.error = String(error);
    throw error;
  } finally {
    await writeFile(
      resolve(artifact, "browser-image-output.json"),
      `${JSON.stringify(report, null, 2)}\n`,
    );
    await Promise.all(
      clients.map((client) => client.close().catch(() => undefined)),
    );
  }
}

export async function verifyBrowserScreenshotRedaction(
  cell: (
    code: string,
    error?: RegExp,
  ) => Promise<Awaited<ReturnType<Client["callTool"]>>>,
  page: Page,
  artifact: string,
) {
  const captured = await cell("await tab.getScreenshot();");
  const image = captured.content.find((item) => item.type === "image");
  assert(image);
  const png = Buffer.from(image.data, "base64");
  await writeFile(resolve(artifact, "redacted-browser.png"), png);
  const secretBox = await page.locator("input[type=password]").boundingBox();
  assert(secretBox);
  const ratio = await page.evaluate(() => devicePixelRatio);
  const masked = pngPixel(
    png,
    Math.round((secretBox.x + 5) * ratio),
    Math.round((secretBox.y + 5) * ratio),
  );
  assert.deepEqual(
    [masked.r, masked.g, masked.b, masked.a],
    [0, 0, 0, 255],
    "password box is opaque, not just bullet-masked",
  );
}
