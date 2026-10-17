import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { mkdir, unlink, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { homedir } from "node:os";
import { join } from "node:path";
import { WebSocket, WebSocketServer } from "ws";
import { systemClipboard } from "./clipboard.js";
import { NativeWorker } from "./native.js";

const directory = join(homedir(), "Library/Caches/macos-computer-use/browsers");
await mkdir(directory, { recursive: true, mode: 0o700 });
const token = randomBytes(32).toString("hex");
const tokenBytes = Buffer.from(token);
function authenticated(authorization: string | undefined): boolean {
  const provided = Buffer.from(authorization?.replace(/^Bearer /, "") ?? "");
  // timingSafeEqual throws when byte lengths differ; HTTP header string lengths are not bytes.
  return (
    provided.length === tokenBytes.length &&
    timingSafeEqual(provided, tokenBytes)
  );
}
const registry = join(directory, `${process.pid}.json`);
const clients = new Map<string, WebSocket>();
const clientTasks = new Map<string, string>();
let stoppedTasks = new Set<string>();
const clipboardRequests = new Map<
  string,
  { id: number; input: Record<string, unknown> }
>();
let buffered = Buffer.alloc(0);
let registered = false;
let protocolVersion = 1;
const native = new NativeWorker();
let checkingPause = false;
/** The user's blocked websites, forwarded to the extension when they change. */
let blockedSites: string[] = [];
let policySent = "";
let wasPaused = false;
let browserIdentity: Promise<string | undefined> | undefined;
async function operatorPaused() {
  browserIdentity ??= native
    .request("list_apps")
    .then(
      (result) =>
        (result.apps as { pid: number; bundleId?: string }[]).find(
          (app) => app.pid === process.ppid,
        )?.bundleId,
    );
  const bundleId = await browserIdentity;
  const feedback = await native.request("feedback");
  const paused = feedback.paused === true;
  const settings = feedback.settings as { blockedSites?: unknown } | undefined;
  const sites = Array.isArray(settings?.blockedSites)
    ? settings.blockedSites.filter(
        (site): site is string => typeof site === "string",
      )
    : [];
  const policy = JSON.stringify(sites);
  if (policy !== policySent) {
    blockedSites = sites;
    policySent = policy;
    send({ type: "policy", blockedSites: sites });
  }
  const stopped = new Set<string>();
  for (const target of (feedback.stoppedTargets ?? []) as {
    kind?: string;
    bundleId?: string;
    pid?: number;
    pids?: number[];
    taskIds?: unknown;
  }[]) {
    if (
      target.kind !== "browser" ||
      (!(target.pids ?? [target.pid]).includes(process.ppid) &&
        !(bundleId && target.bundleId === bundleId)) ||
      !Array.isArray(target.taskIds)
    )
      continue;
    for (const task of target.taskIds)
      if (typeof task === "string") stopped.add(task);
  }
  const newlyStopped = [...stopped].filter((task) => !stoppedTasks.has(task));
  stoppedTasks = stopped;
  if (newlyStopped.length) {
    send({ type: "operator_stop", taskIds: newlyStopped });
    for (const [id, socket] of clients)
      if (stoppedTasks.has(clientTasks.get(id) ?? ""))
        socket.close(4002, "app_stopped_by_user");
  }
  if (paused && !wasPaused) {
    send({ type: "operator_stop" });
    // Queued input on an existing connection must not run after the user paused: every client
    // reconnects, and reconnecting is refused until computer use is resumed.
    for (const socket of clients.values())
      socket.close(4001, "operator_paused");
  }
  wasPaused = paused;
  return paused;
}
const pauseMonitor = setInterval(() => {
  if (!clients.size || checkingPause) return;
  checkingPause = true;
  void operatorPaused()
    .catch(() => {})
    .finally(() => {
      checkingPause = false;
    });
}, 500);
pauseMonitor.unref();
function send(packet: unknown) {
  const data = Buffer.from(JSON.stringify(packet));
  if (data.length > 1024 * 1024) {
    if (protocolVersion < 2)
      throw new Error(
        "extension_update_required: Reload the macOS Computer Use MCP extension before transferring large payloads; nothing was sent",
      );
    const value = packet as {
      type: string;
      clientId: string;
      message: { id?: number; sessionId?: string };
    };
    if (value.type !== "cdp" || data.length > 80 * 1024 * 1024)
      throw new Error(
        "Native request exceeds the 80 MiB encoded-message limit",
      );
    const transferId = randomUUID();
    const size = 384 * 1024;
    for (
      let offset = 0, sequence = 0;
      offset < data.length;
      offset += size, sequence++
    )
      send({
        type: "cdp_chunk",
        clientId: value.clientId,
        transferId,
        messageId: value.message.id,
        sessionId: value.message.sessionId,
        sequence,
        total: Math.ceil(data.length / size),
        bytes: data.length,
        data: data.subarray(offset, offset + size).toString("base64"),
      });
    return;
  }
  const header = Buffer.alloc(4);
  header.writeUInt32LE(data.length);
  process.stdout.write(Buffer.concat([header, data]));
}
const server = createServer((req, res) => {
  if (
    req.method === "GET" &&
    req.url === "/status" &&
    !req.headers.origin &&
    authenticated(req.headers.authorization)
  ) {
    res.writeHead(200, {
      "content-type": "application/json",
      "cache-control": "no-store",
    });
    res.end(JSON.stringify({ connected: registered, pid: process.pid }));
    return;
  }
  res.writeHead(404);
  res.end();
});
const sockets = new WebSocketServer({
  noServer: true,
  maxPayload: 80 * 1024 * 1024,
});
server.on("upgrade", (req, socket, head) => {
  // Rejected upgrades still own a raw socket; a peer reset must not crash the native host.
  socket.on("error", () => {});
  const origin = req.headers.origin;
  if (origin || !authenticated(req.headers.authorization)) {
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
    typeof request.headers["x-macos-computer-use-task"] === "string"
      ? request.headers["x-macos-computer-use-task"]
      : id;
  clientTasks.set(id, taskId);
  send({ type: "scope", clientId: id, tabId, taskId });
  socket.on("message", (data) => {
    try {
      const message = JSON.parse(data.toString());
      const cleanup = [
        "MacOSComputerUse.listTabs",
        "MacOSComputerUse.endTask",
        "MacOSComputerUse.downloadCancel",
        "Browser.close",
      ].includes(message.method);
      void (cleanup ? Promise.resolve(false) : operatorPaused())
        .then((paused) => {
          // An extension older than protocol 3 cannot check blocked websites: refuse rather than
          // let a blocked site through.
          if (!cleanup && blockedSites.length && protocolVersion < 3) {
            socket.send(
              JSON.stringify({
                id: message.id,
                sessionId: message.sessionId,
                error: {
                  code: -32000,
                  message:
                    "extension_update_required: Reload the macOS Computer Use extension; this copy cannot enforce the user's blocked websites, so nothing was sent.",
                },
              }),
            );
          } else if (paused || (!cleanup && stoppedTasks.has(taskId))) {
            socket.send(
              JSON.stringify({
                id: message.id,
                sessionId: message.sessionId,
                error: {
                  code: -32000,
                  message: paused
                    ? "operator_paused: Resume computer use from the macOS Computer Use menu bar before continuing."
                    : "app_stopped_by_user: The user stopped this browser task. Do not retry it in this task.",
                },
              }),
            );
          } else if (message.method === "MacOSComputerUse.clipboard") {
            if (tabId === undefined)
              throw new Error("Clipboard access requires a selected tab");
            clipboardRequests.set(`${id}:${message.id}`, {
              id: message.id,
              input: message.params ?? {},
            });
            send({
              type: "cdp",
              clientId: id,
              message: { ...message, params: { operation: "authorize" } },
            });
          } else send({ type: "cdp", clientId: id, message });
        })
        .catch((error) => {
          if (socket.readyState === WebSocket.OPEN)
            socket.send(
              JSON.stringify({
                id: message.id,
                sessionId: message.sessionId,
                error: { code: -32000, message: String(error) },
              }),
            );
        });
    } catch {
      socket.close(1009, "Message too large or invalid");
    }
  });
  socket.on("close", () => {
    clients.delete(id);
    clientTasks.delete(id);
    for (const key of clipboardRequests.keys())
      if (key.startsWith(`${id}:`)) clipboardRequests.delete(key);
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
      protocolVersion?: number;
    };
    buffered = buffered.subarray(4 + size);
    if (packet.type === "hello" && !registered) {
      protocolVersion = packet.protocolVersion ?? 1;
      registered = true;
      send({ type: "ready" });
      // An isolated managed profile (src/browser-isolated.ts) registers with its owner task, so
      // only that task selects it and it never matches the user's browser by name.
      const isolated = process.env.MACOS_COMPUTER_USE_ISOLATED_PROFILE
        ? {
            profile: process.env.MACOS_COMPUTER_USE_ISOLATED_PROFILE,
            taskId: process.env.MACOS_COMPUTER_USE_ISOLATED_TASK ?? "",
          }
        : undefined;
      void writeFile(
        registry,
        JSON.stringify({
          pid: process.pid,
          browserPid: process.ppid,
          id: packet.instanceId,
          ...(isolated ? { isolated } : {}),
          name: isolated
            ? "Chrome for Testing (isolated)"
            : (packet.name ?? "Chrome"),
          type: "extension",
          protocolVersion,
          port: address.port,
          token,
        }),
        { mode: 0o600 },
      );
    }
    if (packet.type === "cdp" && packet.clientId) {
      const client = clients.get(packet.clientId);
      const message = packet.message as {
        id?: number;
        result?: { authorized?: boolean };
        error?: unknown;
      };
      const key = `${packet.clientId}:${message.id}`;
      const clipboard = clipboardRequests.get(key);
      if (clipboard) {
        clipboardRequests.delete(key);
        if (message.error || !message.result?.authorized) {
          if (client?.readyState === WebSocket.OPEN)
            client.send(JSON.stringify(packet.message));
        } else
          void operatorPaused()
            .then((paused) => {
              if (
                paused ||
                stoppedTasks.has(clientTasks.get(packet.clientId ?? "") ?? "")
              )
                throw new Error(
                  "operator_stopped: Clipboard access was canceled before dispatch",
                );
              if (client?.readyState !== WebSocket.OPEN)
                throw new Error(
                  "Clipboard caller disconnected before dispatch",
                );
              return systemClipboard(clipboard.input);
            })
            .then(
              (result) => {
                if (client?.readyState === WebSocket.OPEN)
                  client.send(JSON.stringify({ id: clipboard.id, result }));
              },
              (error) => {
                if (client?.readyState === WebSocket.OPEN)
                  client.send(
                    JSON.stringify({
                      id: clipboard.id,
                      error: { code: -32000, message: String(error) },
                    }),
                  );
              },
            );
      } else if (client?.readyState === WebSocket.OPEN)
        client.send(JSON.stringify(packet.message));
    }
  }
});
async function close() {
  clearInterval(pauseMonitor);
  native.close();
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
