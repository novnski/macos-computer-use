// Normal public tool routes over F's real native fixture and owner-bound engine.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { processEnv } from "./rust-action-settle-helpers.js";
import { eventually, type setup } from "./rust-system-lifecycle-helpers.js";

type ToolResult = Awaited<ReturnType<Client["callTool"]>>;
function decode(result: ToolResult): Record<string, unknown> {
  const output =
    result.structuredContent ??
    result.content
      .filter((block) => block.type === "text")
      .map((block) => {
        try {
          return JSON.parse(block.text);
        } catch {
          return null;
        }
      })
      .find((value) => value && typeof value === "object" && value.data);
  assert.ok(output && typeof output === "object" && "data" in output);
  return (output as { data: Record<string, unknown> }).data;
}
async function image(
  result: ToolResult,
  metadata: Record<string, unknown>,
  mode: "inline" | "file",
) {
  assert.equal(typeof metadata.contentIndex, "number");
  const block = result.content[Number(metadata.contentIndex)];
  assert.ok(block);
  let bytes: Buffer;
  if (mode === "inline") {
    assert.equal(block.type, "image");
    assert.ok(block.type === "image");
    bytes = Buffer.from(block.data, "base64");
  } else {
    assert.equal(block.type, "text");
    assert.ok(block.type === "text");
    const file = JSON.parse(block.text).imageFile;
    assert.ok(file);
    bytes = await readFile(file.path);
    assert.equal(file.bytes, bytes.length);
    assert.equal(file.expiresInSeconds, 1800);
  }
  assert.ok(
    bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])),
  );
  assert.equal(bytes.readUInt32BE(16), metadata.pixelWidth ?? metadata.width);
  assert.equal(bytes.readUInt32BE(20), metadata.pixelHeight ?? metadata.height);
  return {
    sha256: createHash("sha256").update(bytes).digest("hex"),
    bytes: bytes.length,
  };
}

export async function verifyCaptureOutputConsumers(
  lab: Awaited<ReturnType<typeof setup>>,
  app: string,
  windowId: number,
) {
  assert.equal(process.env.MACOS_COMPUTER_USE_E2E_VM, "1");
  const evidence: unknown[] = [];
  const record: Record<string, unknown> = { outcome: "failed", evidence };
  const clicks = async () => {
    const fixture = await lab.readFixture();
    assert.ok("compatibilityClicks" in fixture);
    assert.equal(typeof fixture.compatibilityClicks, "number");
    return Number(fixture.compatibilityClicks);
  };
  const clients: Client[] = [];
  try {
    for (const mode of ["inline", "file"] as const) {
      const client = new Client({
        name: `capture-consumers-${mode}`,
        version: "1",
      });
      clients.push(client);
      await client.connect(
        new StdioClientTransport({
          command: resolve(lab.root, "dist/mcu-server"),
          env: {
            ...processEnv(),
            MACOS_COMPUTER_USE_ENGINE_SOCKET: lab.socket,
            MACOS_COMPUTER_USE_RUST_CONNECTED_SERVER: "1",
            MACOS_COMPUTER_USE_MIGRATION_PROBE: "0",
            MACOS_COMPUTER_USE_IMAGE_OUTPUT: mode,
          },
          stderr: "pipe",
        }),
      );
      const observe = async () => {
        const reply = await client.callTool({
          name: "macos_find",
          arguments: {
            app,
            role: "button",
            title: "Compatibility Increment",
            format: "json",
          },
        });
        assert.notEqual(reply.isError, true);
        const data = decode(reply);
        const matches = data.matches as { elementId: string; title: string }[];
        const button = matches?.find(
          (match) => match.title === "Compatibility Increment",
        );
        assert.ok(button);
        assert.ok(typeof data.observationId === "string");
        return {
          observationId: data.observationId,
          elementId: button.elementId,
        };
      };
      const beforeAction = await clicks();
      const action = await client.callTool({
        name: "macos_click",
        arguments: { ...(await observe()), includeScreenshot: true },
      });
      assert.notEqual(action.isError, true);
      const actionData = decode(action);
      assert.equal(actionData.dispatched, true);
      const actionImage = await image(
        action,
        actionData.screenshot as Record<string, unknown>,
        mode,
      );
      await eventually(
        clicks,
        (value) => value === beforeAction + 1,
        "one public action effect with image output",
      );
      assert.doesNotMatch(
        JSON.stringify(action),
        /"artifact"\s*:|"engineInstanceId"\s*:|__mcuImageMaterialization/,
      );
      const beforeBatch = await clicks();
      const authority = await observe();
      const batch = await client.callTool({
        name: "macos_batch",
        arguments: {
          app,
          observationId: authority.observationId,
          windowId,
          steps: [
            { type: "click", elementId: authority.elementId },
            { type: "capture", windowId },
          ],
          finalCapture: true,
        },
      });
      assert.notEqual(batch.isError, true);
      const batchData = decode(batch);
      assert.equal(batchData.status, "completed");
      const steps = batchData.steps as {
        status: string;
        capture?: { screenshot: Record<string, unknown> };
      }[];
      assert.equal(steps[0].status, "dispatched");
      assert.ok(steps[1].capture?.screenshot);
      const stepImage = await image(batch, steps[1].capture.screenshot, mode);
      const finalCapture = batchData.finalCapture as {
        screenshot: Record<string, unknown>;
      };
      assert.ok(finalCapture?.screenshot);
      const finalImage = await image(batch, finalCapture.screenshot, mode);
      assert.notEqual(
        steps[1].capture.screenshot.contentIndex,
        finalCapture.screenshot.contentIndex,
      );
      await eventually(
        clicks,
        (value) => value === beforeBatch + 1,
        "one public batch action effect with step and final image output",
      );
      assert.doesNotMatch(
        JSON.stringify(batch),
        /"artifact"\s*:|"engineInstanceId"\s*:|__mcuImageMaterialization/,
      );
      evidence.push({
        mode,
        actionImage,
        stepImage,
        finalImage,
        beforeAction,
        afterAction: beforeAction + 1,
        beforeBatch,
        afterBatch: await clicks(),
      });
    }
    record.outcome = "passed";
    return record;
  } catch (error) {
    record.error = String(error);
    throw error;
  } finally {
    await writeFile(
      resolve(lab.artifact, "capture-output-consumers.json"),
      `${JSON.stringify(record, null, 2)}\n`,
    );
    await Promise.all(
      clients.map((client) => client.close().catch(() => undefined)),
    );
  }
}
