import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmod, lstat, mkdir, open, unlink } from "node:fs/promises";
import { createConnection, createServer, type Socket } from "node:net";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import {
  type CallToolResult,
  fromJsonSchema,
  McpServer,
  type Tool,
} from "@modelcontextprotocol/server";
import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";
import { z } from "zod/v4";
import { batchBudget } from "./batch.js";
import { nativeRequestTimeout } from "./native.js";

// Executor's short-lived stdio clients use this bridge. Each opaque session ID
// owns a regular, persistent server.js process; direct MCP clients are unchanged.
const file = fileURLToPath(import.meta.url);
const directory = resolve(
  process.env.MACOS_COMPUTER_USE_GATEWAY_DIR ??
    resolve(dirname(file), "../build/gateway"),
);
const socketPath = resolve(directory, "ipc.sock");
const maxBytes = 32 * 1024 * 1024;
const pendingSockets = new Set<Socket>();
const idleMs = Number(
  process.env.MACOS_COMPUTER_USE_GATEWAY_IDLE_MS ?? 8 * 60 * 60 * 1000,
);
const node = process.env.MACOS_COMPUTER_USE_NODE_PATH ?? process.execPath;
type Packet = {
  op: "catalog" | "open" | "call" | "close" | "status" | "stop";
  session_id?: string;
  name?: string;
  args?: Record<string, unknown>;
};
type Reply = { ok: true; data: unknown } | { ok: false; error: string };
const message = (error: unknown) =>
  error instanceof Error ? error.message : String(error);
const textResult = (value: unknown): CallToolResult => ({
  content: [{ type: "text", text: JSON.stringify(value) }],
});
function toolTimeout(name: string, args: Record<string, unknown> = {}) {
  if (name === "macos_batch")
    return nativeRequestTimeout({ timeoutMs: batchBudget(args) });
  return name === "js"
    ? typeof args.timeout_ms === "number" &&
      Number.isFinite(args.timeout_ms) &&
      args.timeout_ms > 0
      ? args.timeout_ms
      : 30000
    : nativeRequestTimeout(args);
}

async function privateDirectory() {
  if (Buffer.byteLength(socketPath) > 100)
    throw new Error(
      "Gateway socket path is too long; use MACOS_COMPUTER_USE_GATEWAY_DIR.",
    );
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const info = await lstat(directory);
  if (
    !info.isDirectory() ||
    info.uid !== process.getuid?.() ||
    info.mode & 0o077
  )
    throw new Error(
      "Gateway directory must be an owned, private directory (0700).",
    );
  if (!Number.isSafeInteger(idleMs) || idleMs < 1000)
    throw new Error(
      "MACOS_COMPUTER_USE_GATEWAY_IDLE_MS must be at least 1000.",
    );
}

function receive(socket: Socket, onPacket: (value: unknown) => void) {
  let buffer = "";
  let received = false;
  socket.setEncoding("utf8");
  socket.on("data", (chunk: string) => {
    if (received) return;
    buffer += chunk;
    if (Buffer.byteLength(buffer) > maxBytes) {
      socket.destroy(new Error("Gateway message exceeds 32 MiB"));
      return;
    }
    const end = buffer.indexOf("\n");
    if (end < 0) return;
    received = true;
    try {
      onPacket(JSON.parse(buffer.slice(0, end)));
    } catch (error) {
      socket.destroy(new Error(message(error)));
    }
  });
}

function rpc(
  packet: Packet,
  timeout = 40000,
  signal?: AbortSignal,
): Promise<unknown> {
  return new Promise((accept, reject) => {
    const socket = createConnection(socketPath);
    pendingSockets.add(socket);
    const abort = () =>
      socket.destroy(
        new Error(
          "Gateway request cancelled; active action outcome may be unknown. Do not replay.",
        ),
      );
    signal?.addEventListener("abort", abort, { once: true });
    let answered = false;
    const timer = setTimeout(
      () => {
        socket.destroy(
          new Error(
            "Gateway timed out; action outcome unknown. Do not replay.",
          ),
        );
      },
      Math.min(timeout, 2 ** 31 - 1),
    );
    socket.once("connect", () => socket.write(`${JSON.stringify(packet)}\n`));
    receive(socket, (value) => {
      const reply = value as Reply;
      answered = true;
      socket.destroy();
      if (reply.ok) accept(reply.data);
      else reject(new Error(reply.error));
    });
    socket.once("error", reject);
    socket.once("close", () => {
      pendingSockets.delete(socket);
      signal?.removeEventListener("abort", abort);
      clearTimeout(timer);
      if (!answered)
        reject(
          new Error(
            "Gateway disconnected; action outcome unknown. Do not replay.",
          ),
        );
    });
    if (signal?.aborted) abort();
  });
}

async function ensureDaemon() {
  await privateDirectory();
  try {
    await rpc({ op: "status" }, 1500);
    return;
  } catch (error) {
    // Never retry a tool call. Only an unconnected status probe may start a daemon.
    if (
      !["ENOENT", "ECONNREFUSED"].includes(
        (error as NodeJS.ErrnoException).code ?? "",
      )
    )
      throw error;
  }
  const lock = resolve(directory, "startup.lock");
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    handle = await open(lock, "wx", 0o600);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  if (handle) {
    try {
      await handle.writeFile(String(process.pid));
      // Recheck after acquiring the startup lock; another proxy may have won.
      let running = false;
      try {
        await rpc({ op: "status" }, 1500);
        running = true;
      } catch (error) {
        if (
          !["ENOENT", "ECONNREFUSED"].includes(
            (error as NodeJS.ErrnoException).code ?? "",
          )
        )
          throw error;
      }
      if (!running) {
        const old = await lstat(socketPath).catch((error) => {
          if (error.code !== "ENOENT") throw error;
          return undefined;
        });
        if (old) {
          if (!old.isSocket() || old.uid !== process.getuid?.())
            throw new Error("Unsafe gateway socket path");
          await unlink(socketPath);
        }
        const log = await open(resolve(directory, "daemon.log"), "a", 0o600);
        try {
          const child = spawn(node, [file, "--daemon"], {
            detached: true,
            stdio: ["ignore", log.fd, log.fd],
            env: { ...process.env, MACOS_COMPUTER_USE_GATEWAY_DIR: directory },
          });
          child.on("error", (error) =>
            process.stderr.write(`${message(error)}\n`),
          );
          child.unref();
          await waitForDaemon();
        } finally {
          await log.close();
        }
      }
    } finally {
      await handle.close();
      await unlink(lock);
    }
  } else await waitForDaemon();
}

async function waitForDaemon() {
  for (let attempt = 0; attempt < 100; attempt++) {
    try {
      await rpc({ op: "status" }, 1000);
      return;
    } catch (error) {
      if (
        !["ENOENT", "ECONNREFUSED"].includes(
          (error as NodeJS.ErrnoException).code ?? "",
        )
      )
        throw error;
    }
    await new Promise((done) => setTimeout(done, 50));
  }
  throw new Error(
    "Gateway did not start. Inspect daemon.log and any stale startup.lock; no action was replayed.",
  );
}

async function daemon() {
  await privateDirectory();
  type Session = {
    client: Client;
    pid: number | null;
    queue: Promise<unknown>;
    active: number;
    lastUsed: number;
    dead: boolean;
  };
  const sessions = new Map<string, Session>();
  const createClient = async () => {
    const client = new Client({
      name: "macos-computer-use-gateway",
      version: "1",
    });
    const transport = new StdioClientTransport({
      command: node,
      args: [resolve(dirname(file), "server.js")],
      env: {
        ...Object.fromEntries(
          Object.entries(process.env).filter(
            (entry): entry is [string, string] => entry[1] !== undefined,
          ),
        ),
        MACOS_COMPUTER_USE_TASK_ID: randomUUID(),
      },
      stderr: "inherit",
      maxBufferSize: maxBytes,
    });
    try {
      await client.connect(transport);
    } catch (error) {
      await client.close().catch(() => {});
      throw error;
    }
    return { client, pid: transport.pid };
  };
  const catalogClient = await createClient();
  const catalog = await catalogClient.client.listTools();
  await catalogClient.client.close();
  let stopping = false;
  const dispatch = async (
    packet: Packet,
    connected: () => boolean,
  ): Promise<unknown> => {
    if (stopping) throw new Error("Gateway is stopping; no action dispatched");
    if (packet.op === "status")
      return { pid: process.pid, sessions: sessions.size, idleMs };
    if (packet.op === "catalog") return catalog;
    if (packet.op === "stop") {
      setTimeout(() => void stop(), 30);
      return { stopped: true };
    }
    if (packet.op === "open") {
      if (sessions.size >= 8)
        throw new Error(
          "Gateway session limit (8); close an existing session first",
        );
      const id = randomUUID();
      // Reserve before awaiting so simultaneous opens cannot exceed the limit.
      const session = {
        active: 0,
        lastUsed: Date.now(),
        dead: false,
        queue: Promise.resolve(),
      } as Session;
      sessions.set(id, session);
      try {
        Object.assign(session, await createClient());
        session.client.onclose = () => {
          session.dead = true;
        };
        if (!connected()) {
          await session.client.close();
          throw new Error("Session opener disconnected");
        }
        return {
          session_id: id,
          serverPid: session.pid,
          daemonPid: process.pid,
          idleTimeoutMs: idleMs,
        };
      } catch (error) {
        sessions.delete(id);
        throw error;
      }
    }
    const session =
      typeof packet.session_id === "string"
        ? sessions.get(packet.session_id)
        : undefined;
    if (!session?.client)
      throw new Error(
        "session_not_found: call session_open for a new session. Previous bindings are unavailable; observe before continuing.",
      );
    if (
      packet.op !== "close" &&
      (packet.op !== "call" ||
        !catalog.tools.some((tool) => tool.name === packet.name))
    )
      throw new Error("Unknown gateway operation/tool");
    session.active++;
    const action = session.queue.then(async () => {
      if (!connected())
        throw new Error("request_abandoned: queued action was not dispatched");
      if (packet.op === "close") {
        sessions.delete(packet.session_id as string);
        await session.client.close();
        return textResult({ closed: true });
      }
      if (session.dead)
        throw new Error(
          "session_lost: runtime exited; do not replay. Close this session and open a new one.",
        );
      const timeout = toolTimeout(packet.name as string, packet.args) + 5000;
      return session.client.callTool(
        { name: packet.name as string, arguments: packet.args ?? {} },
        { timeout: Math.min(timeout, 2 ** 31 - 1) },
      );
    });
    session.queue = action.catch(() => {});
    try {
      return await action;
    } finally {
      session.active--;
      session.lastUsed = Date.now();
    }
  };
  const server = createServer((socket) => {
    socket.on("error", () => {});
    socket.setTimeout(10000, () => socket.destroy());
    receive(socket, (raw) => {
      socket.setTimeout(0);
      const packet = raw as Packet;
      void Promise.resolve()
        .then(() => dispatch(packet, () => !socket.destroyed))
        .then(
          (data) => socket.end(`${JSON.stringify({ ok: true, data })}\n`),
          (error) =>
            socket.end(
              `${JSON.stringify({ ok: false, error: message(error) })}\n`,
            ),
        );
    });
  });
  const stop = async () => {
    if (stopping) return;
    stopping = true;
    clearInterval(sweep);
    server.close();
    setTimeout(() => process.exit(0), 3000).unref();
    await Promise.allSettled(
      [...sessions.values()].map((session) => session.client?.close()),
    );
    process.exit(0);
  };
  const sweep = setInterval(
    () => {
      for (const [id, session] of sessions) {
        if (
          session.client &&
          !session.active &&
          Date.now() - session.lastUsed > idleMs
        ) {
          sessions.delete(id);
          void session.client.close().catch(() => {});
        }
      }
    },
    Math.min(idleMs, 60000),
  );
  process.on("SIGTERM", () => void stop());
  process.on("SIGINT", () => void stop());
  server.on("error", (error) => {
    console.error(error);
    void stop();
  });
  server.listen(socketPath, () => {
    void chmod(socketPath, 0o600);
  });
}

async function proxy() {
  await ensureDaemon();
  const server = new McpServer({
    name: "macos-computer-use-gateway",
    version: "0.1.0",
  });
  server.server.onclose = () => {
    for (const socket of pendingSockets) socket.destroy();
  };
  const sessionSchema = z.object({
    session_id: z
      .string()
      .uuid()
      .describe(
        "ID from session_open. Reuse only within this chat; never guess an ID.",
      ),
  });
  server.registerTool(
    "session_open",
    {
      description:
        "Create an isolated persistent computer-use session. Save the returned session_id and pass it to every later tool call, even across separate Executor executions. At task end call turn_ended; session_close releases it permanently. No default or globally shared session exists.",
      inputSchema: z.object({}),
      annotations: {
        destructiveHint: false,
        readOnlyHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async (_args, context) =>
      textResult(await rpc({ op: "open" }, 40000, context.mcpReq.signal)),
  );
  server.registerTool(
    "session_close",
    {
      description:
        "Permanently close this gateway session, discarding bindings and releasing its processes/temporary tabs. Other sessions are unaffected. Unknown IDs fail; do not replay uncertain actions.",
      inputSchema: sessionSchema,
      annotations: {
        destructiveHint: true,
        readOnlyHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({ session_id }, context) =>
      (await rpc(
        { op: "close", session_id },
        40000,
        context.mcpReq.signal,
      )) as CallToolResult,
  );
  const catalog = (await rpc({ op: "catalog" })) as { tools: Tool[] };
  for (const tool of catalog.tools) {
    server.registerTool(
      tool.name,
      {
        title: tool.title,
        description: `Requires session_id from session_open; reuse that ID across calls. ${tool.description ?? ""}`,
        annotations: tool.annotations,
        inputSchema: fromJsonSchema<Record<string, unknown>>({
          ...tool.inputSchema,
          properties: {
            ...tool.inputSchema.properties,
            session_id: {
              type: "string",
              format: "uuid",
              description: "Isolated session ID returned by session_open",
            },
          },
          required: [...(tool.inputSchema.required ?? []), "session_id"],
        }),
      },
      async (args, context) => {
        const { session_id, ...input } = args;
        const timeout = toolTimeout(tool.name, input) + 10000;
        return (await rpc(
          {
            op: "call",
            session_id: session_id as string,
            name: tool.name,
            args: input,
          },
          timeout,
          context.mcpReq.signal,
        )) as CallToolResult;
      },
    );
  }
  await server.connect(new StdioServerTransport());
}

if (process.argv.includes("--daemon")) await daemon();
else if (process.argv.includes("--stop"))
  console.log(await rpc({ op: "stop" }));
else if (process.argv.includes("--status"))
  console.log(await rpc({ op: "status" }));
else await proxy();
