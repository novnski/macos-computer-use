// VM-only transparent engine relay. Normal replies pass through byte-for-byte. Explicit fault
// modes change only the new capability/counts, preserving the owner-binding envelope.
import assert from "node:assert/strict";
import { createConnection, createServer, type Socket } from "node:net";

export type SearchWireMode = "native" | "legacy" | "missing-counts";
export type SearchWireFrame = {
  request: Record<string, unknown>;
  reply: Record<string, unknown>;
  requestBytes: number;
  replyBytes: number;
  deliveredReplyBytes: number;
  requestText: string;
  replyText: string;
  deliveredReplyText: string;
};

export async function searchProjectionWire(path: string, destination: string) {
  assert.equal(process.env.MACOS_COMPUTER_USE_E2E_VM, "1");
  let mode: SearchWireMode = "native";
  const frames: SearchWireFrame[] = [];
  const sockets = new Set<Socket>();
  const maxBytes = 32 * 1024 * 1024;
  const server = createServer((client) => {
    const selected = mode;
    const upstream = createConnection(destination);
    sockets.add(client);
    sockets.add(upstream);
    let requestBuffer = Buffer.alloc(0);
    let replyBuffer = Buffer.alloc(0);
    let request: Record<string, unknown> | undefined;
    let requestBytes = 0;
    let requestText = "";
    const fail = () => {
      client.destroy();
      upstream.destroy();
    };
    client.once("close", () => {
      sockets.delete(client);
      upstream.destroy();
    });
    upstream.once("close", () => {
      sockets.delete(upstream);
    });
    client.on("error", fail);
    upstream.on("error", fail);
    client.on("data", (chunk: Buffer) => {
      if (!request) {
        requestBuffer = Buffer.concat([requestBuffer, chunk]);
        if (requestBuffer.length > maxBytes) return fail();
        const newline = requestBuffer.indexOf(10);
        if (newline >= 0) {
          try {
            request = JSON.parse(requestBuffer.subarray(0, newline).toString());
          } catch {
            return fail();
          }
          requestBytes = newline + 1;
          requestText = requestBuffer.subarray(0, newline + 1).toString();
          requestBuffer = Buffer.alloc(0);
        }
      }
      upstream.write(chunk);
    });
    upstream.on("data", (chunk: Buffer) => {
      replyBuffer = Buffer.concat([replyBuffer, chunk]);
      if (replyBuffer.length > maxBytes) return fail();
      const newline = replyBuffer.indexOf(10);
      if (newline < 0) return;
      const original = replyBuffer.subarray(0, newline + 1);
      let reply: Record<string, unknown>;
      try {
        reply = JSON.parse(original.toString());
      } catch {
        return fail();
      }
      // Engine responses are tagged {method, data} inside the existing owner-bound reply.
      const result = reply.data as
        | { method?: string; data?: Record<string, unknown> }
        | undefined;
      let delivered = original;
      if (selected === "legacy" && result?.method === "health" && result.data) {
        delete result.data.nativeSearchProjection;
        delivered = Buffer.from(`${JSON.stringify(reply)}\n`);
      }
      if (
        selected === "missing-counts" &&
        result?.method === "perception" &&
        result.data
      ) {
        delete result.data.search;
        delivered = Buffer.from(`${JSON.stringify(reply)}\n`);
      }
      if (frames.length >= 500) return fail();
      frames.push({
        request: request ?? {},
        reply,
        requestBytes,
        replyBytes: original.length,
        deliveredReplyBytes: delivered.length,
        requestText,
        replyText: original.toString(),
        deliveredReplyText: delivered.toString(),
      });
      client.write(delivered);
      client.write(replyBuffer.subarray(newline + 1));
      replyBuffer = Buffer.alloc(0);
    });
    upstream.on("end", () => client.end());
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(path, resolve);
  });
  return {
    frames,
    setMode(value: SearchWireMode) {
      mode = value;
    },
    async close() {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
    },
  };
}
