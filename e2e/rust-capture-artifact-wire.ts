import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createConnection, createServer, type Socket } from "node:net";
import { resolve } from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { processEnv, resultText } from "./rust-action-settle-helpers.js";
import type { Artifact } from "./rust-capture-artifacts-support.js";
import { hash } from "./rust-capture-artifacts-support.js";

type Json = Record<string, unknown>;
export type Exchange = {
  method: string;
  artifactRequested: boolean;
  requestBytes: number;
  replyBytes: number;
  artifacts: Artifact[];
};

function artifacts(value: unknown): Artifact[] {
  if (!value || typeof value !== "object") return [];
  const row = value as Json;
  const found: Artifact[] = [];
  if (row.artifact && typeof row.artifact === "object")
    found.push(row.artifact as Artifact);
  // Step captures precede the batch's final capture in public MCP content.
  for (const child of [
    row.data,
    row.screenshot,
    ...(Array.isArray(row.steps) ? row.steps : []),
    row.capture,
    row.finalCapture,
  ]) {
    if (child && !Array.isArray(child)) found.push(...artifacts(child));
  }
  return found;
}

export async function captureWire(
  path: string,
  upstreamPath: string,
  legacy = false,
) {
  const sockets = new Set<Socket>();
  const exchanges: Exchange[] = [];
  const server = createServer((downstream) => {
    const upstream = createConnection(upstreamPath);
    sockets.add(upstream);
    sockets.add(downstream);
    let request = Buffer.alloc(0);
    let response = Buffer.alloc(0);
    let exchange: Exchange | undefined;
    const stop = () => {
      upstream.destroy();
      downstream.destroy();
    };
    upstream.on("error", stop);
    downstream.on("error", stop);
    upstream.on("close", () => {
      sockets.delete(upstream);
      downstream.end();
    });
    downstream.on("close", () => {
      sockets.delete(downstream);
      upstream.destroy();
    });
    downstream.on("data", (chunk: Buffer) => {
      request = Buffer.concat([request, chunk]);
      if (request.length > 32 * 1024 * 1024) return stop();
      const newline = request.indexOf(10);
      if (newline < 0) return;
      if (!exchange) {
        const frame = JSON.parse(
          request.subarray(0, newline).toString(),
        ) as Json;
        const inner = frame.request as Json | undefined;
        exchange = {
          method: String(inner?.method ?? frame.op),
          artifactRequested: frame.capture_artifact_v1 === true,
          requestBytes: request.length,
          replyBytes: 0,
          artifacts: [],
        };
        exchanges.push(exchange);
      }
      upstream.write(request);
      request = Buffer.alloc(0);
    });
    upstream.on("data", (chunk: Buffer) => {
      response = Buffer.concat([response, chunk]);
      if (response.length > 32 * 1024 * 1024) return stop();
      while (true) {
        const newline = response.indexOf(10);
        if (newline < 0) return;
        const frame = JSON.parse(
          response.subarray(0, newline).toString(),
        ) as Json;
        if (legacy && exchange?.method === "health") {
          const body = (frame.data as Json | undefined)?.data as
            | Json
            | undefined;
          if (body) delete body.captureArtifactV1;
        }
        const serialized =
          legacy && exchange?.method === "health"
            ? Buffer.from(`${JSON.stringify(frame)}\n`)
            : Buffer.from(response.subarray(0, newline + 1));
        if (exchange) {
          exchange.replyBytes += serialized.length;
          exchange.artifacts.push(...artifacts(frame));
        }
        downstream.write(serialized);
        response = response.subarray(newline + 1);
      }
    });
  });
  await new Promise<void>((resolveReady, reject) => {
    server.once("error", reject);
    server.listen(path, resolveReady);
  });
  return {
    exchanges,
    async close() {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((done) => server.close(() => done()));
    },
  };
}

export async function publicCaptureClient(
  root: string,
  socket: string,
  session: string,
  mode: "inline" | "file",
) {
  const client = new Client({ name: `capture-follow-${mode}`, version: "1" });
  const transport = new StdioClientTransport({
    command: resolve(root, "dist/mcu-server"),
    env: {
      ...processEnv(),
      MACOS_COMPUTER_USE_ENGINE_SOCKET: socket,
      MACOS_COMPUTER_USE_ENGINE_SESSION_ID: session,
      MACOS_COMPUTER_USE_RUST_CONNECTED_SERVER: "1",
      MACOS_COMPUTER_USE_MIGRATION_PROBE: "0",
      MACOS_COMPUTER_USE_TOOL_PROFILE: "full",
      MACOS_COMPUTER_USE_IMAGE_OUTPUT: mode,
    },
    stderr: "pipe",
  });
  await client.connect(transport);
  return { client, transport, close: () => client.close() };
}

export type PublicResult = Awaited<ReturnType<Client["callTool"]>>;
export function publicData(result: PublicResult): Json {
  if (result.structuredContent) return result.structuredContent as Json;
  for (const block of result.content) {
    if (block.type !== "text" || !block.text.trim().startsWith("{")) continue;
    const row = JSON.parse(block.text) as Json;
    if ("ok" in row) return row;
  }
  assert.fail("public result has no outcome envelope");
}

export async function assertOutputArtifacts(
  result: PublicResult,
  expected: Artifact[],
) {
  const digests: string[] = [];
  for (const part of result.content) {
    if (part.type === "image")
      digests.push(hash(Buffer.from(part.data, "base64")));
    if (part.type === "text" && part.text.trim().startsWith("{")) {
      const value = JSON.parse(part.text) as { imageFile?: { path: string } };
      if (value.imageFile)
        digests.push(hash(await readFile(value.imageFile.path)));
    }
  }
  assert.deepEqual(
    digests,
    expected.map((image) => image.sha256),
  );
  assert.ok(digests.length > 0);
  return digests;
}

export async function verifyFreshCaptures(
  client: Client,
  exchanges: readonly Exchange[],
  app: string,
) {
  const capture = async () => {
    const start = exchanges.length;
    const result = await client.callTool(
      { name: "macos_screenshot", arguments: { app, format: "png" } },
      { timeout: 20000 },
    );
    assert.notEqual(result.isError, true, resultText(result));
    const reads = exchanges
      .slice(start)
      .filter((row) => row.method === "perceive");
    assert.equal(
      reads.length,
      1,
      "one native perception request per screenshot",
    );
    assert.equal(reads[0].artifactRequested, true);
    assert.equal(reads[0].artifacts.length, 1);
    const [artifact] = reads[0].artifacts;
    await assertOutputArtifacts(result, [artifact]);
    return {
      artifactId: artifact.artifactId,
      captureId: artifact.captureId,
      sha256: artifact.sha256,
    };
  };
  const first = await capture();
  const second = await capture();
  assert.notEqual(first.artifactId, second.artifactId);
  assert.notEqual(first.captureId, second.captureId);
  return { first, second };
}
