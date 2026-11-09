// VM-only raw transport. The caller is also the MCP forwarding proxy's process, so both
// paths have the same kernel peer identity. Bound target comes from an actual MCP frame.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createConnection, createServer, type Socket } from "node:net";
export type BoundTarget = {
  id: string;
  expectedOwner: { pid: number; processStart: number; instanceId: string };
};
export type RawReply = {
  id: string;
  ok: boolean;
  data?: { method: string; data: Record<string, unknown> };
  error?: { code: string; message: string; details?: Record<string, unknown> };
};
export function rawOwnerCall(
  socket: string,
  owner: BoundTarget,
  request: Record<string, unknown>,
) {
  const id = randomUUID();
  return new Promise<RawReply>((resolve, reject) => {
    const connection = createConnection(socket);
    let bytes = Buffer.alloc(0);
    connection.setTimeout(30_000, () =>
      connection.destroy(
        new Error("raw request timeout; observe before deciding, never replay"),
      ),
    );
    connection.once("error", reject);
    connection.once("connect", () =>
      connection.write(
        `${JSON.stringify({
          op: "call",
          id,
          trace: { traceId: randomUUID(), spanId: randomUUID() },
          timeout_ms: 25_000,
          session_id: owner,
          input_wait_ms: 0,
          request,
        })}\n`,
      ),
    );
    connection.on("data", (chunk: Buffer) => {
      bytes = Buffer.concat([bytes, chunk]);
      if (bytes.length > 8 * 1024 * 1024) {
        connection.destroy(new Error("raw reply exceeded 8MiB"));
        return;
      }
      const end = bytes.indexOf(10);
      if (end < 0) return;
      connection.end();
      try {
        const reply = JSON.parse(
          bytes.subarray(0, end).toString("utf8"),
        ) as RawReply;
        assert.equal(reply.id, id, "raw reply correlation");
        resolve(reply);
      } catch (error) {
        reject(error);
      }
    });
    connection.once("end", () => {
      if (bytes.indexOf(10) < 0)
        reject(
          new Error("raw request ended before terminal reply; never replay"),
        );
    });
  });
}

// Transparent byte relay. Responses stream with socket backpressure, including large images.
// Only the small first request line is inspected to record the real engine/session binding.
export async function sameOwnerRelay(path: string, enginePath: string) {
  const sockets = new Set<Socket>();
  const requests: Array<{ session_id?: BoundTarget; method?: string }> = [];
  const server = createServer((client) => {
    const upstream = createConnection(enginePath);
    sockets.add(client);
    sockets.add(upstream);
    let prefix = Buffer.alloc(0);
    let inspected = false;
    client.on("data", (chunk: Buffer) => {
      if (inspected) return;
      prefix = Buffer.concat([prefix, chunk]);
      if (prefix.length > 128 * 1024) {
        client.destroy(new Error("request header exceeded bound"));
        return;
      }
      const end = prefix.indexOf(10);
      if (end < 0) return;
      inspected = true;
      try {
        const frame = JSON.parse(prefix.subarray(0, end).toString("utf8")) as {
          session_id?: BoundTarget;
          request?: { method?: string };
        };
        if (requests.length >= 256) requests.shift();
        requests.push({
          session_id: frame.session_id,
          method: frame.request?.method,
        });
        prefix = Buffer.alloc(0);
      } catch (error) {
        client.destroy(
          error instanceof Error ? error : new Error(String(error)),
        );
      }
    });
    client.on("error", () => upstream.destroy());
    upstream.on("error", () => client.destroy());
    client.on("close", () => {
      sockets.delete(client);
      upstream.destroy();
    });
    upstream.on("close", () => {
      sockets.delete(upstream);
    });
    client.pipe(upstream);
    upstream.pipe(client);
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(path, resolve);
  });
  return {
    requests,
    async close() {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
