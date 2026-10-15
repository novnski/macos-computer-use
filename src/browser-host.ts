import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { mkdir, unlink, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { homedir } from "node:os";
import { join } from "node:path";
import { WebSocket, WebSocketServer } from "ws";

const directory = join(homedir(), "Library/Caches/desktop-use-mcp/browsers");
await mkdir(directory, { recursive: true, mode: 0o700 });
const token = randomBytes(32).toString("hex");
const registry = join(directory, `${process.pid}.json`);
const clients = new Map<string, WebSocket>();
let buffered = Buffer.alloc(0);
let registered = false;
function send(packet: unknown) {
  const data = Buffer.from(JSON.stringify(packet));
  if (data.length > 1024 * 1024)
    throw new Error("Native message exceeds Chrome's 1 MiB outbound limit");
  const header = Buffer.alloc(4);
  header.writeUInt32LE(data.length);
  process.stdout.write(Buffer.concat([header, data]));
}
const server = createServer((_req, res) => {
  res.writeHead(404);
  res.end();
});
const sockets = new WebSocketServer({
  noServer: true,
  maxPayload: 16 * 1024 * 1024,
});
server.on("upgrade", (req, socket, head) => {
  const value = req.headers.authorization?.replace(/^Bearer /, "") ?? "";
  const origin = req.headers.origin;
  if (
    origin ||
    value.length !== token.length ||
    !timingSafeEqual(Buffer.from(value), Buffer.from(token))
  ) {
    socket.end("HTTP/1.1 403 Forbidden\r\n\r\n");
    return;
  }
  sockets.handleUpgrade(req, socket, head, (ws) =>
    sockets.emit("connection", ws, req),
  );
});
sockets.on("connection", (socket, request) => {
  const id = randomUUID();
  clients.set(id, socket);
  const selected = new URL(
    request.url ?? "/",
    "http://localhost",
  ).searchParams.get("tabId");
  const tabId = selected === null ? undefined : Number(selected);
  if (tabId !== undefined && !Number.isInteger(tabId)) {
    socket.close();
    return;
  }
  const taskId =
    typeof request.headers["x-desktop-use-task"] === "string"
      ? request.headers["x-desktop-use-task"]
      : id;
  send({ type: "scope", clientId: id, tabId, taskId });
  socket.on("message", (data) => {
    try {
      send({ type: "cdp", clientId: id, message: JSON.parse(data.toString()) });
    } catch {
      socket.close(1009, "Message too large or invalid");
    }
  });
  socket.on("close", () => {
    clients.delete(id);
    send({ type: "disconnect", clientId: id });
  });
});
await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
const address = server.address();
if (!address || typeof address === "string")
  throw new Error("No listening address");
process.stdin.on("data", (chunk: Buffer) => {
  buffered = Buffer.concat([buffered, chunk]);
  while (buffered.length >= 4) {
    const size = buffered.readUInt32LE(0);
    if (size > 64 * 1024 * 1024) {
      process.exitCode = 1;
      process.stdin.destroy();
      return;
    }
    if (buffered.length < 4 + size) return;
    const packet = JSON.parse(buffered.subarray(4, 4 + size).toString()) as {
      type: string;
      instanceId?: string;
      name?: string;
      clientId?: string;
      message?: unknown;
    };
    buffered = buffered.subarray(4 + size);
    if (packet.type === "hello" && !registered) {
      registered = true;
      void writeFile(
        registry,
        JSON.stringify({
          pid: process.pid,
          browserPid: process.ppid,
          id: packet.instanceId,
          name: packet.name ?? "Chrome",
          type: "extension",
          port: address.port,
          token,
        }),
        { mode: 0o600 },
      );
    }
    if (packet.type === "cdp" && packet.clientId) {
      const client = clients.get(packet.clientId);
      if (client?.readyState === WebSocket.OPEN)
        client.send(JSON.stringify(packet.message));
    }
  }
});
async function close() {
  for (const socket of clients.values()) socket.close();
  sockets.close();
  server.close();
  await unlink(registry).catch(() => {});
}
process.stdin.on("end", () => void close());
for (const signal of ["SIGTERM", "SIGINT"] as const)
  process.on(signal, () => {
    void close().finally(() => process.exit(0));
  });
