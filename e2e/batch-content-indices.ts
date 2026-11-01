// Real direct/resource-link and gateway/file output for a multi-capture batch.
// Expectations are independent of the server's image-ordinal mapping.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFile, stat } from "node:fs/promises";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { productLaunch } from "../scripts/product-entrypoints.js";
import type { Json } from "./batch.js";
import { gatewayDir } from "./socket-dir.js";

export async function captureContentIndices(context: {
  root: string;
  env: Record<string, string>;
  app: () => string;
}) {
  const { root, env, app } = context;
  const options = {
    ...env,
    MACOS_COMPUTER_USE_RESULT_LINK_CHARS: "24000",
    MACOS_COMPUTER_USE_STRUCTURED_CONTENT: "on",
  };
  const gatewayEnv = {
    ...options,
    MACOS_COMPUTER_USE_IMAGE_OUTPUT: "file",
    MACOS_COMPUTER_USE_GATEWAY_DIR: gatewayDir("batch-indices"),
  };
  const direct = new Client({ name: "batch-index-direct", version: "1" });
  const gateway = new Client({ name: "batch-index-gateway", version: "1" });
  let sessionId = "";
  const receipts: Json[] = [];
  async function invoke(client: Client, name: string, args: Json) {
    return client.callTool({ name, arguments: args }, { timeout: 240_000 });
  }
  function parsedText(result: Json) {
    for (const block of result.content ?? []) {
      if (block.type !== "text") continue;
      try {
        return JSON.parse(block.text);
      } catch {
        // The shortened head is not a JSON document.
      }
    }
    return undefined;
  }
  try {
    await direct.connect(
      new StdioClientTransport({
        ...productLaunch(root, "mcp", {
          ...options,
          MACOS_COMPUTER_USE_IMAGE_OUTPUT: "inline",
        }),
        stderr: "pipe",
      }),
    );
    await gateway.connect(
      new StdioClientTransport({
        ...productLaunch(root, "gateway", gatewayEnv),
        stderr: "pipe",
      }),
    );
    const opened = await invoke(gateway, "session_open", {});
    sessionId = parsedText(opened)?.session_id;
    assert.ok(sessionId, "gateway session id");
    for (const [client, mode] of [
      [direct, "resource"],
      [gateway, "file"],
    ] as const) {
      const session = mode === "file" ? { session_id: sessionId } : {};
      const observation = await invoke(client, "macos_observe", {
        ...session,
        app: app(),
        limit: 2000,
      });
      const observed =
        (observation.structuredContent as Json)?.data ??
        parsedText(observation)?.data;
      assert.ok(observed?.observationId, `fresh ${mode} observation`);
      // Four mid-run captures + final capture stay within the five-image batch limit.
      // The forty-six no-op waits make this a deliberately large, non-mutating result.
      const steps = [
        ...Array.from({ length: 46 }, () => ({ type: "wait", ms: 0 })),
        ...Array.from({ length: 4 }, () => ({ type: "capture" })),
      ];
      const result = await invoke(client, "macos_batch", {
        ...session,
        app: app(),
        observationId: observed.observationId,
        steps,
        finalCapture: true,
      });
      assert.notEqual(
        result.isError,
        true,
        JSON.stringify(result.content).slice(0, 1000),
      );
      const blocks = result.content as Json[];
      let envelope: Json;
      if (mode === "resource") {
        const link = blocks.find((block) => block.type === "resource_link");
        assert.ok(
          link?.uri,
          "large direct response includes an MCP resource link",
        );
        const resource = await client.readResource({ uri: link.uri });
        envelope = JSON.parse((resource.contents[0] as { text: string }).text);
      } else {
        const resultFile = blocks
          .map((block) => {
            if (block.type !== "text") return undefined;
            try {
              return JSON.parse(block.text).resultFile;
            } catch {
              return undefined;
            }
          })
          .find(Boolean);
        assert.ok(
          resultFile?.path,
          "large gateway response includes a private result file",
        );
        assert.equal((await stat(resultFile.path)).mode & 0o777, 0o600);
        envelope = JSON.parse(await readFile(resultFile.path, "utf8"));
      }
      assert.equal(envelope.ok, true);
      assert.equal(envelope.data.status, "completed");
      const captures = [
        ...envelope.data.steps
          .filter((step: Json) => step.type === "capture")
          .map((step: Json) => step.capture),
        envelope.data.finalCapture,
      ];
      assert.equal(captures.length, 5);
      let previous = -1;
      for (const capture of captures) {
        assert.equal(capture.coherence.mode, "validated_before_after");
        const index = capture.screenshot.contentIndex;
        assert.ok(
          Number.isInteger(index) && index > previous && index < blocks.length,
          `${mode} content index ${index}`,
        );
        previous = index;
        const block = blocks[index];
        let png: Buffer;
        if (mode === "resource") {
          assert.equal(block.type, "image");
          png = Buffer.from(block.data, "base64");
        } else {
          assert.equal(block.type, "text");
          const imageFile = JSON.parse(block.text).imageFile;
          assert.ok(
            imageFile?.path,
            "content index names the corresponding image-file block",
          );
          assert.equal((await stat(imageFile.path)).mode & 0o777, 0o600);
          png = await readFile(imageFile.path);
        }
        assert.equal(png.subarray(0, 8).toString("hex"), "89504e470d0a1a0a");
        assert.equal(png.readUInt32BE(16), capture.screenshot.pixelWidth);
        assert.equal(png.readUInt32BE(20), capture.screenshot.pixelHeight);
      }
      receipts.push({
        mode,
        indices: captures.map(
          (capture: Json) => capture.screenshot.contentIndex,
        ),
        contentTypes: blocks.map((block) => block.type),
      });
    }
    return { receipts };
  } finally {
    if (sessionId)
      await invoke(gateway, "session_close", { session_id: sessionId }).catch(
        () => {},
      );
    await Promise.all([
      direct.close().catch(() => {}),
      gateway.close().catch(() => {}),
    ]);
    const stop = productLaunch(root, "gateway", gatewayEnv);
    spawnSync(stop.command, [...stop.args, "--stop"], {
      env: stop.env,
      timeout: 10_000,
    });
  }
}
