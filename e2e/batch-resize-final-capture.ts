// Explicit finalCapture is a fresh user-requested read; prove real image delivery and engine ACK.
import assert from "node:assert/strict";
import { chmod, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { productLaunch } from "../scripts/product-entrypoints.js";
import { publicationProxy } from "./ax-actions-publication-proxy.js";
import { decodePng, magentaBox } from "./batch-support.js";
import { socketPath } from "./socket-dir.js";

type Rect = { x: number; y: number; width: number; height: number };
type Element = {
  elementId?: string;
  role?: string;
  title?: string;
  bounds?: Rect;
};
type Envelope = {
  ok: boolean;
  error?: { code?: string };
  data?: {
    observationId?: string | null;
    requiresObservation?: boolean;
    elements?: Element[];
    status?: string;
    steps?: { status?: string; dispatched?: boolean }[];
    finalCapture?: {
      observationId?: string;
      elements?: Element[];
      coherence?: { mode?: string };
      screenshot?: {
        captureId?: string;
        contentIndex?: number;
        pixelWidth?: number;
        pixelHeight?: number;
        bounds?: Rect;
      };
    };
  };
};
type State = { sentinel: number; events: { name: string }[] };
type Command = { event: { before?: Rect; after?: Rect } };

export async function batchResizeFinalCapture(context: {
  root: string;
  dir: string;
  env: Record<string, string>;
  engineSocket: string;
  pid: number;
  command: (value: string) => Promise<Command>;
  readState: () => Promise<State>;
}) {
  const { root, dir, env, engineSocket, pid, command, readState } = context;
  // A private engine endpoint must be 0600 and derive from its worker socket, as every other
  // proxied suite does; otherwise the server exits before its first request ("Connection closed").
  const proxySocket = socketPath("resize-ack.sock.engine");
  const proxy = await publicationProxy(proxySocket, engineSocket);
  await chmod(proxySocket, 0o600);
  const client = new Client({
    name: "batch-resize-final-capture",
    version: "1",
  });
  const launch = productLaunch(root, "mcp", {
    ...env,
    MACOS_COMPUTER_USE_SOCKET_PATH: proxySocket.slice(0, -".engine".length),
    MACOS_COMPUTER_USE_ENGINE_SOCKET: proxySocket,
  });
  const transport = new StdioClientTransport({ ...launch, stderr: "pipe" });
  const evidence: Record<string, unknown> = { ack: proxy.receipt };
  let stderrBytes = 0;
  transport.stderr?.on("data", (chunk: Buffer) => {
    stderrBytes += chunk.length;
  });
  let pending: Promise<Awaited<ReturnType<Client["callTool"]>>> | undefined;
  const decode = (result: Awaited<ReturnType<Client["callTool"]>>) =>
    (result.structuredContent ??
      JSON.parse(
        result.content.find((item) => item.type === "text")?.text ?? "null",
      )) as Envelope;
  try {
    await client.connect(transport);
    await command("reset");
    const before = await readState();
    const raw = await client.callTool(
      {
        name: "macos_observe",
        arguments: { app: String(pid), format: "json" },
      },
      { timeout: 30_000 },
    );
    const observed = decode(raw);
    assert.equal(observed.ok, true, JSON.stringify(observed.error));
    assert.ok(observed.data?.observationId);
    const target = observed.data.elements?.find(
      (row) => row.role === "AXButton" && row.title === "Resize target",
    );
    const sentinel = observed.data.elements?.find(
      (row) => row.role === "AXButton" && row.title === "Sentinel",
    );
    assert.ok(target?.elementId && target.bounds && sentinel?.elementId);
    const moved = await command("move");
    assert.ok(moved.event.before && moved.event.after);
    const delta = moved.event.after.x - moved.event.before.x;
    assert.ok(
      Math.abs(delta) > 1,
      "fixture actually moved the original target",
    );
    const ackBefore = proxy.receipt.filter(
      (event) =>
        event.event === "request" && event.method === "observation_published",
    ).length;
    proxy.arm();
    pending = client.callTool(
      {
        name: "macos_batch",
        arguments: {
          app: String(pid),
          observationId: observed.data.observationId,
          finalCapture: true,
          steps: [
            { type: "click", elementId: target.elementId },
            { type: "click", elementId: sentinel.elementId },
          ],
        },
      },
      { timeout: 30_000 },
    );
    void pending.catch(() => {});
    await proxy.waitCaptured();
    assert.equal(
      proxy.heldReply?.ok,
      true,
      "the real engine acknowledged the delivered capture authority",
    );
    assert.equal(
      proxy.receipt.filter(
        (event) =>
          event.event === "request" && event.method === "observation_published",
      ).length,
      ackBefore + 1,
    );
    proxy.release();
    const result = await pending;
    const batch = decode(result);
    evidence.reply = result;
    assert.equal(batch.ok, false, "the original moved target is refused");
    assert.ok(
      ["stale_target", "element_changed"].includes(String(batch.error?.code)),
      JSON.stringify(batch.error),
    );
    assert.ok(batch.data);
    assert.equal(batch.data.status, "stopped");
    assert.equal(batch.data.steps?.[0]?.dispatched, false);
    assert.equal(batch.data.steps?.[1]?.status, "not_executed");
    const capture = batch.data.finalCapture;
    assert.ok(capture?.observationId && capture.screenshot?.captureId);
    assert.equal(batch.data.requiresObservation, false);
    assert.equal(batch.data.observationId, capture.observationId);
    assert.notEqual(capture.observationId, observed.data.observationId);
    assert.equal(capture.coherence?.mode, "validated_before_after");
    const index = capture.screenshot.contentIndex;
    assert.ok(
      Number.isInteger(index) && typeof index === "number" && index >= 0,
    );
    const image = result.content[index];
    assert.ok(
      image?.type === "image" &&
        typeof image.data === "string" &&
        image.data.length > 0,
      "the actual indexed image bytes were delivered",
    );
    const freshTarget = capture.elements?.find(
      (row) => row.role === "AXButton" && row.title === "Resize target",
    );
    assert.ok(freshTarget?.bounds);
    assert.ok(
      Math.abs(freshTarget.bounds.x - target.bounds.x - delta) <= 2,
      "the capture reflects the moved target",
    );
    assert.ok(
      capture.screenshot.bounds &&
        capture.screenshot.pixelWidth &&
        capture.screenshot.pixelHeight,
    );
    assert.equal(image.mimeType, "image/png");
    const png = decodePng(Buffer.from(image.data, "base64"));
    assert.equal(png.width, capture.screenshot.pixelWidth);
    assert.equal(png.height, capture.screenshot.pixelHeight);
    const box = magentaBox(png);
    const imageBounds = capture.screenshot.bounds;
    const mapped = {
      x:
        imageBounds.x +
        (((box.minX + box.maxX) / 2) * imageBounds.width) / png.width,
      y:
        imageBounds.y +
        (((box.minY + box.maxY) / 2) * imageBounds.height) / png.height,
    };
    assert.ok(
      Math.abs(
        mapped.x - (freshTarget.bounds.x + freshTarget.bounds.width / 2),
      ) < 3,
    );
    assert.ok(
      Math.abs(
        mapped.y - (freshTarget.bounds.y + freshTarget.bounds.height / 2),
      ) < 3,
    );
    evidence.imageReadback = { box, mapped, bounds: freshTarget.bounds };
    await Bun.sleep(300);
    const after = await readState();
    assert.equal(
      after.events
        .slice(before.events.length)
        .filter((event) =>
          ["target_pressed", "target_clicked", "sentinel_pressed"].includes(
            event.name,
          ),
        ).length,
      0,
    );
    assert.equal(after.sentinel, before.sentinel);
    evidence.fixture = { before, moved, after };
    evidence.outcome = "passed";
    return evidence;
  } catch (error) {
    evidence.outcome = "failed";
    evidence.failure = String(error);
    evidence.serverStderrBytes = stderrBytes;
    throw error;
  } finally {
    proxy.release();
    if (pending)
      await Promise.race([pending.catch(() => undefined), Bun.sleep(5_000)]);
    await client.close().catch(() => {});
    await proxy.close();
    evidence.finalFixture = await readState().catch(() => undefined);
    await writeFile(
      resolve(dir, "batch-resize-final-capture.json"),
      JSON.stringify(evidence, null, 2),
      { mode: 0o600 },
    );
  }
}
