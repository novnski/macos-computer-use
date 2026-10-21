// VM transport fixture helpers. The entry suite owns the VM guard and all process lifecycle.
import assert from "node:assert/strict";
import { once } from "node:events";
import { request } from "node:http";
import { createConnection } from "node:net";

export type Endpoint = { pid: number; port: number; token: string; id: string };

export async function status(
  endpoint: Endpoint,
  token = endpoint.token,
  origin?: string,
) {
  return new Promise<number>((accept, reject) => {
    const req = request(
      {
        hostname: "127.0.0.1",
        port: endpoint.port,
        path: "/status",
        headers: {
          Authorization: `Bearer ${token}`,
          ...(origin ? { Origin: origin } : {}),
        },
      },
      (response) => {
        response.resume();
        accept(response.statusCode ?? 0);
      },
    );
    req.setTimeout(3000, () => req.destroy(new Error("status timed out")));
    req.on("error", reject);
    req.end();
  });
}

export async function rawStatus(
  endpoint: Endpoint,
  headers: string,
  path = "/status",
) {
  const socket = createConnection({ host: "127.0.0.1", port: endpoint.port });
  let result = "";
  socket.setTimeout(3000, () => socket.destroy(new Error("raw HTTP timeout")));
  const ended = once(socket, "close");
  socket.on("data", (data) => {
    result += data;
  });
  socket.write(`GET ${path} HTTP/1.1\r\nHost: 127.0.0.1\r\n${headers}\r\n\r\n`);
  await ended;
  return result;
}

export async function oversizedClientFrame(endpoint: Endpoint) {
  const socket = createConnection({ host: "127.0.0.1", port: endpoint.port });
  socket.setTimeout(3000, () =>
    socket.destroy(new Error("frame limit timeout")),
  );
  try {
    const upgraded = new Promise<void>((accept, reject) => {
      let header = "";
      const receive = (data: Buffer) => {
        header += data.toString();
        if (!header.includes("\r\n\r\n")) return;
        socket.off("data", receive);
        try {
          assert.match(header, /^HTTP\/1.1 101 /);
          accept();
        } catch (error) {
          reject(error);
        }
      };
      socket.on("data", receive);
      socket.on("error", reject);
    });
    socket.write(
      `GET /cdp?tabId=41 HTTP/1.1\r\nHost: 127.0.0.1\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nAuthorization: Bearer ${endpoint.token}\r\nx-macos-computer-use-task: oversized-frame-e2e\r\n\r\n`,
    );
    await upgraded;
    const closed = once(socket, "close", { signal: AbortSignal.timeout(5000) });
    const header = Buffer.alloc(14);
    header[0] = 0x81;
    header[1] = 0xff;
    header.writeBigUInt64BE(1024n * 1024n, 2);
    // A masked one-MiB text frame with no body. Rejection must depend on its header.
    socket.write(header);
    await closed;
  } finally {
    socket.destroy();
  }
}
