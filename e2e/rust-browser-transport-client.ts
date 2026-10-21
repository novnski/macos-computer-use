// VM-only wire peers exercise the shipped Rust caller, including failures a valid host rejects.
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { unlink, writeFile } from "node:fs/promises";
import { createServer as createHttpServer } from "node:http";
import { createServer as createNetServer, type Socket } from "node:net";
import { resolve } from "node:path";
import { WebSocketServer } from "ws";

async function rawFrameFailure(
  registryDirectory: string,
  probe: (mode: string, id: string) => Promise<{ outcome: string }>,
  kind: "oversized-response-header" | "unsolicited-compression",
) {
  const token = randomBytes(32).toString("hex");
  const id = `rust-caller-${kind}`;
  const sockets = new Set<Socket>();
  let dispatched = false;
  let headerFlushed = false;
  let closed = false;
  const server = createNetServer((socket) => {
    sockets.add(socket);
    socket.on("error", () => {});
    socket.once("close", () => sockets.delete(socket));
    let source = Buffer.alloc(0);
    const receiveHeader = (data: Buffer) => {
      source = Buffer.concat([source, data]);
      const end = source.indexOf("\r\n\r\n");
      if (end < 0) return;
      socket.off("data", receiveHeader);
      const lines = source.subarray(0, end).toString().split("\r\n");
      const [method, path] = lines.shift()?.split(" ") ?? [];
      const headers = new Map(
        lines.map((line) => {
          const split = line.indexOf(":");
          return [
            line.slice(0, split).toLowerCase(),
            line.slice(split + 1).trim(),
          ];
        }),
      );
      assert.equal(method, "GET");
      assert.equal(headers.get("authorization"), `Bearer ${token}`);
      if (path === "/status") {
        const body = JSON.stringify({
          connected: true,
          pid: process.pid,
          instanceId: id,
        });
        socket.end(
          `HTTP/1.1 200 OK\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`,
        );
        return;
      }
      assert.equal(path, "/cdp?tabId=41");
      assert.equal(headers.get("x-macos-computer-use-task"), "transport-e2e");
      const key = headers.get("sec-websocket-key");
      assert.ok(key);
      const accept = createHash("sha1")
        .update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
        .digest("base64");
      socket.write(
        `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
      );
      socket.once("close", () => {
        closed = true;
      });
      const sendHeader = () => {
        dispatched = true;
        const header =
          kind === "oversized-response-header"
            ? Buffer.from([0x81, 127, 0, 0, 0, 0, 0, 0x20, 0, 1])
            : Buffer.from([0xc1, 0]);
        socket.setNoDelay(true);
        socket.write(header, () => {
          headerFlushed = true;
        });
      };
      const remainder = source.subarray(end + 4);
      if (remainder.length > 0) sendHeader();
      else socket.once("data", sendHeader);
    };
    socket.on("data", receiveHeader);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const record = resolve(registryDirectory, `${process.pid}.json`);
  let registered = false;
  try {
    await writeFile(
      record,
      JSON.stringify({
        pid: process.pid,
        browserPid: process.ppid,
        id,
        name: "Raw wire peer",
        type: "extension",
        protocolVersion: 3,
        port: address.port,
        token,
      }),
      { mode: 0o600, flag: "wx" },
    );
    registered = true;
    const result = await probe("peer-failure", id).catch((error) => {
      throw new Error(
        `${kind}: ${String(error)}; dispatched=${dispatched}; headerFlushed=${headerFlushed}; closed=${closed}`,
      );
    });
    assert.equal(result.outcome, "passed", kind);
    return kind;
  } finally {
    for (const socket of sockets) socket.destroy();
    await new Promise<void>((accept) => server.close(() => accept()));
    if (registered) await unlink(record);
  }
}

export async function callerWireFailures(
  registryDirectory: string,
  probe: (mode: string, id: string) => Promise<{ outcome: string }>,
) {
  assert.equal(process.env.MACOS_COMPUTER_USE_E2E_VM, "1");
  const outcomes: string[] = [
    await rawFrameFailure(
      registryDirectory,
      probe,
      "oversized-response-header",
    ),
    await rawFrameFailure(registryDirectory, probe, "unsolicited-compression"),
  ];
  for (const kind of [
    "fragmented-response-limit",
    "malformed-error-code",
    "missing-reply-outcome",
    "ambiguous-reply",
  ]) {
    const token = randomBytes(32).toString("hex");
    const id = `rust-caller-${kind}`;
    const server = createHttpServer((request, response) => {
      assert.ok(
        request.headers.authorization === `Bearer ${token}`,
        "wire peer authenticates status",
      );
      assert.equal(request.url, "/status");
      response.end(
        JSON.stringify({ connected: true, pid: process.pid, instanceId: id }),
      );
    });
    const peers = new WebSocketServer({
      noServer: true,
      perMessageDeflate: false,
    });
    let dispatched = false;
    let closed = false;
    server.on("upgrade", (request, socket, head) => {
      socket.on("error", () => {});
      assert.ok(
        request.headers.authorization === `Bearer ${token}`,
        "wire peer authenticates upgrade",
      );
      assert.equal(
        request.headers["x-macos-computer-use-task"],
        "transport-e2e",
      );
      peers.handleUpgrade(request, socket, head, (peer) => {
        peer.on("error", () => {});
        peer.once("close", () => {
          closed = true;
        });
        peer.once("message", (data) => {
          dispatched = true;
          const message = JSON.parse(data.toString());
          if (kind === "fragmented-response-limit") {
            const response = JSON.stringify({
              id: message.id,
              result: { padding: "x".repeat(2_200_000) },
            });
            peer.send(response.slice(0, 1_100_000), { fin: false });
            peer.send(response.slice(1_100_000), { fin: true });
          } else if (kind === "malformed-error-code") {
            peer.send(
              JSON.stringify({ id: message.id, error: { code: "invalid" } }),
            );
          } else if (kind === "missing-reply-outcome") {
            peer.send(JSON.stringify({ id: message.id }));
          } else if (kind === "ambiguous-reply") {
            peer.send(
              JSON.stringify({
                id: message.id,
                result: {},
                error: { code: -32042 },
              }),
            );
          }
        });
      });
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const record = resolve(registryDirectory, `${process.pid}.json`);
    let registered = false;
    try {
      await writeFile(
        record,
        JSON.stringify({
          pid: process.pid,
          browserPid: process.ppid,
          id,
          name: "Wire peer",
          type: "extension",
          protocolVersion: 3,
          port: address.port,
          token,
        }),
        { mode: 0o600, flag: "wx" },
      );
      registered = true;
      let result: { outcome: string };
      try {
        result = await probe("peer-failure", id);
      } catch (error) {
        throw new Error(
          `${kind}: ${String(error)}; dispatched=${dispatched}; closed=${closed}`,
        );
      }
      assert.equal(result.outcome, "passed", kind);
      outcomes.push(kind);
    } finally {
      for (const peer of peers.clients) peer.terminate();
      peers.close();
      server.closeAllConnections();
      await new Promise<void>((accept) => server.close(() => accept()));
      if (registered) await unlink(record);
    }
  }
  return outcomes;
}
