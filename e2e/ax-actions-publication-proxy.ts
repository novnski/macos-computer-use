// Hold one genuine observation_published reply from the app-owned engine. The request and
// response are never synthesized: the proxy only delays delivery so reset can race the ACK.
import assert from "node:assert/strict";
import { createConnection, createServer, type Socket } from "node:net";

export async function publicationProxy(path: string, engineSocket: string) {
  const connections = new Set<Socket>();
  const receipt: {
    event: string;
    at: number;
    method?: string;
    ok?: boolean;
    code?: string;
  }[] = [];
  let armed = false;
  let held:
    | {
        client: Socket;
        bytes: Buffer;
        ended: boolean;
        markReleased: () => void;
      }
    | undefined;
  let wake: (() => void) | undefined;
  let captured: Promise<void> | undefined;
  let heldReply: { ok?: boolean; error?: { code?: string } } | undefined;
  const server = createServer((client) => {
    const upstream = createConnection(engineSocket);
    connections.add(client);
    connections.add(upstream);
    let parsed = false;
    let request = Buffer.alloc(0);
    let response = Buffer.alloc(0);
    let target = false;
    let released = false;
    let upstreamEnded = false;
    client.on("error", () => upstream.destroy());
    upstream.on("error", () => client.destroy());
    client.on("close", () => {
      connections.delete(client);
      upstream.destroy();
    });
    upstream.on("close", () => {
      connections.delete(upstream);
    });
    client.on("data", (chunk: Buffer) => {
      if (parsed) {
        upstream.write(chunk);
        return;
      }
      request = Buffer.concat([request, chunk]);
      if (request.length > 16 * 1024 * 1024) {
        client.destroy();
        return;
      }
      const newline = request.indexOf(10);
      if (newline < 0) return;
      try {
        const frame = JSON.parse(request.subarray(0, newline).toString()) as {
          request?: { method?: string };
        };
        const method = frame.request?.method;
        receipt.push({ event: "request", method, at: Date.now() });
        if (armed && method === "observation_published") {
          target = true;
          armed = false;
        }
        parsed = true;
        upstream.write(request);
        request = Buffer.alloc(0);
      } catch {
        client.destroy();
      }
    });
    upstream.on("data", (chunk: Buffer) => {
      if (!target) {
        client.write(chunk);
        return;
      }
      response = Buffer.concat([response, chunk]);
      if (response.length > 16 * 1024 * 1024) {
        client.destroy();
        return;
      }
      if (response.indexOf(10) < 0) return;
      try {
        heldReply = JSON.parse(
          response.subarray(0, response.indexOf(10)).toString(),
        );
      } catch {
        heldReply = {};
      }
      held = {
        client,
        bytes: response,
        ended: upstreamEnded,
        markReleased: () => {
          released = true;
        },
      };
      response = Buffer.alloc(0);
      receipt.push({
        event: "ack_reply_held",
        at: Date.now(),
        ok: heldReply?.ok,
        code: heldReply?.error?.code,
      });
      wake?.();
      wake = undefined;
    });
    upstream.on("end", () => {
      upstreamEnded = true;
      if (target && held?.client === client) held.ended = true;
      else if (!target || released) client.end();
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(path, resolve);
  });
  return {
    receipt,
    arm() {
      assert.equal(armed, false);
      assert.equal(held, undefined);
      heldReply = undefined;
      captured = new Promise<void>((resolve) => {
        wake = resolve;
      });
      armed = true;
    },
    get heldReply() {
      return heldReply;
    },
    async waitCaptured() {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        assert.ok(captured, "proxy was not armed");
        await Promise.race([
          captured,
          new Promise<never>((_, reject) => {
            timer = setTimeout(
              () => reject(new Error("observation ACK was not captured")),
              5000,
            );
          }),
        ]);
      } finally {
        if (timer) clearTimeout(timer);
      }
    },
    release() {
      if (!held) return;
      const response = held;
      held = undefined;
      targetReleased(response);
    },
    async close() {
      if (held) {
        const response = held;
        held = undefined;
        targetReleased(response);
      }
      for (const connection of connections) connection.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
  function targetReleased(response: {
    client: Socket;
    bytes: Buffer;
    ended: boolean;
    markReleased: () => void;
  }) {
    receipt.push({ event: "ack_reply_released", at: Date.now() });
    response.markReleased();
    if (!response.client.destroyed) {
      response.client.write(response.bytes);
      if (response.ended) response.client.end();
    }
  }
}
