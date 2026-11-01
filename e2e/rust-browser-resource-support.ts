// Private helpers for the real, VM-only browser resource lifecycle E2E.
import assert from "node:assert/strict";
import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readdir, readFile, writeFile } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { createConnection } from "node:net";
import { resolve } from "node:path";
import {
  Client,
  type JSONRPCMessage,
  type Transport,
} from "@modelcontextprotocol/client";
import { processEnv } from "./rust-action-settle-helpers.js";
import { resultText } from "./rust-js-connection.js";
import { engine, eventually, status } from "./rust-startup-install-wire.js";

export type LeaseStatus = {
  resourceId: string;
  leaseToken: string;
  parentSessionId: string;
  owner: {
    pid: number;
    uid: number;
    startSeconds: number;
    startMicroseconds: number;
  };
  engineInstanceId: string;
  phase: string;
};
export type Recovery = {
  engineSocket: string;
  lease: LeaseStatus;
  kind: string;
  profilePath: string | null;
  uploadRoot: string;
};
export type Marker = {
  version: number;
  recovery: Recovery;
  taskId: string;
  endpointId: string;
  registry: string;
};
export type Endpoint = {
  id: string;
  port: number;
  token: string;
  policyIdentity: string;
  protocolVersion: number;
  cleanupProtocolVersion: number;
  policyReady: boolean;
};
export type EngineStatus = Awaited<ReturnType<typeof status>> & {
  resourceLeases: number;
  unknownSessions: number;
  recoveringSessions: number;
};
export const readStatus = async (socket: string) =>
  (await status(socket)) as EngineStatus;
export const idle = (value: EngineStatus) =>
  !value.busy &&
  value.activeSessions === 0 &&
  value.activeRequests === 0 &&
  value.resourceLeases === 0 &&
  value.unknownSessions === 0 &&
  value.recoveringSessions === 0;

// SDK's default stdio close escalates to SIGKILL after four seconds. This transport still uses
// the SDK Client and actual stdio MCP protocol, but ends stdin and records the real child exit
// without converting a slow clean disconnect into an unreported owner-death test.
export class TrackedStdio implements Transport {
  onclose?: Transport["onclose"];
  onerror?: Transport["onerror"];
  onmessage?: Transport["onmessage"];
  child?: ChildProcessWithoutNullStreams;
  stderr = "";
  exit?: { code: number | null; signal: NodeJS.Signals | null };
  private buffer = "";
  private exited?: Promise<void>;
  constructor(
    private readonly command: string,
    private readonly env: Record<string, string>,
    private readonly args: string[] = [],
  ) {}
  async start() {
    assert(!this.child, "transport starts once");
    const child = spawn(this.command, this.args, {
      env: this.env,
      stdio: "pipe",
    });
    this.child = child;
    this.exited = new Promise((done) => {
      child.once("exit", (code, signal) => {
        this.exit = { code, signal };
        this.onclose?.();
        done();
      });
    });
    child.on("error", (error) => this.onerror?.(error));
    child.stdin.on("error", (error) => this.onerror?.(error));
    child.stderr.on("data", (chunk) => {
      this.stderr = `${this.stderr}${chunk}`.slice(-16000);
    });
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      this.buffer += chunk;
      if (Buffer.byteLength(this.buffer) > 2_000_000) {
        this.onerror?.(new Error("MCP response exceeded E2E bound"));
        return;
      }
      for (;;) {
        const newline = this.buffer.indexOf("\n");
        if (newline < 0) break;
        const line = this.buffer.slice(0, newline);
        this.buffer = this.buffer.slice(newline + 1);
        try {
          this.onmessage?.(JSON.parse(line) as JSONRPCMessage);
        } catch (error) {
          this.onerror?.(
            error instanceof Error ? error : new Error(String(error)),
          );
        }
      }
    });
    await new Promise<void>((done, reject) => {
      child.once("spawn", done);
      child.once("error", reject);
    });
  }
  async send(message: JSONRPCMessage) {
    const input = this.child?.stdin;
    assert(input && !input.destroyed, "MCP stdin is open");
    await new Promise<void>((done, reject) => {
      input.write(`${JSON.stringify(message)}\n`, (error) =>
        error ? reject(error) : done(),
      );
    });
  }
  async waitForExit(timeoutMs = 30_000) {
    assert(this.exited, "transport was started");
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        this.exited,
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () => reject(new Error("MCP child did not exit")),
            timeoutMs,
          );
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
    assert(this.exit, "MCP child exit was observed");
    return this.exit;
  }
  async close() {
    if (!this.child) return;
    if (!this.exit) this.child.stdin.end();
    await this.waitForExit();
  }
  detach() {
    this.child?.stdin.destroy();
    this.child?.stdout.destroy();
    this.child?.stderr.destroy();
    this.child?.unref();
  }
}

export type Owner = {
  client: Client;
  transport: TrackedStdio;
  session: string;
};
export async function connectOwner(
  root: string,
  env: Record<string, string>,
  label: string,
  clients: Owner[],
) {
  const session = `browser-${label}-${randomUUID()}`;
  const client = new Client({
    name: `browser-resource-${label}`,
    version: "1",
  });
  const transport = new TrackedStdio(resolve(root, "dist/mcu-server"), {
    ...processEnv(),
    ...env,
    MACOS_COMPUTER_USE_MIGRATION_PROBE: "0",
    MACOS_COMPUTER_USE_RUST_CONNECTED_SERVER: "1",
    MACOS_COMPUTER_USE_ENGINE_SESSION_ID: session,
  });
  const owner = { client, transport, session };
  clients.push(owner);
  await client.connect(transport);
  return owner;
}
export async function cell(owner: Owner, code: string, receipts: unknown[]) {
  const receipt: {
    session: string;
    code: string;
    result?: unknown;
    error?: string;
  } = {
    session: owner.session,
    code,
  };
  receipts.push(receipt);
  try {
    const result = await owner.client.callTool(
      { name: "js", arguments: { code, timeout_ms: 30_000 } },
      { timeout: 40_000 },
    );
    receipt.result = result;
    assert.notEqual(result.isError, true, resultText(result));
    return result;
  } catch (error) {
    receipt.error = String(error);
    throw error;
  }
}

export async function markerFor(
  uploadParent: string,
  socket: string,
  registry: string,
  owner: Owner,
  privateDir: string,
  label: string,
) {
  const marker = await eventually(
    async () => {
      const names = await readdir(uploadParent).catch(() => []);
      for (const name of names) {
        const path = resolve(uploadParent, name, "mcu-resource.json");
        const bytes = await readFile(path, "utf8").catch(() => undefined);
        if (!bytes) continue;
        const value = JSON.parse(bytes) as Marker;
        if (value.recovery.lease.parentSessionId === owner.session)
          return value;
      }
      return undefined;
    },
    Boolean,
    `resource marker for ${label}`,
  );
  assert(marker);
  const { recovery } = marker;
  assert.equal(marker.version, 1);
  assert.equal(marker.registry, registry);
  assert.equal(recovery.engineSocket, socket);
  assert.equal(recovery.kind, "browser_task");
  assert.equal(recovery.profilePath, null);
  assert.equal(recovery.lease.parentSessionId, owner.session);
  assert.equal(recovery.lease.owner.pid, owner.transport.child?.pid);
  assert.equal(
    recovery.uploadRoot,
    resolve(uploadParent, recovery.lease.resourceId),
  );
  assert(/^[0-9a-f-]{36}$/.test(recovery.lease.resourceId));
  assert(/^[0-9a-f-]{36}$/.test(recovery.lease.leaseToken));
  assert(marker.taskId && marker.endpointId);
  await writeFile(
    resolve(privateDir, `${label}-marker.json`),
    JSON.stringify(marker, null, 2),
    { mode: 0o600 },
  );
  return marker;
}
export async function endpointFor(
  registry: string,
  marker: Marker,
): Promise<Endpoint> {
  for (const name of await readdir(registry)) {
    const text = await readFile(resolve(registry, name), "utf8").catch(
      () => undefined,
    );
    if (!text) continue;
    const endpoint = JSON.parse(text) as Endpoint;
    if (endpoint.id === marker.endpointId) {
      assert(endpoint.policyReady && endpoint.policyIdentity);
      assert(
        endpoint.protocolVersion >= 4 && endpoint.cleanupProtocolVersion === 1,
      );
      assert(endpoint.port > 0 && /^[0-9a-f]{64}$/.test(endpoint.token));
      return endpoint;
    }
  }
  throw new Error("marker endpoint missing from private registry");
}

// Each probe changes one ownership component, sends no browser command and demands an actual
// 403. A timeout, transport failure or unexpected upgrade is not proof of refusal.
export async function refusedUpgrade(
  endpoint: Endpoint,
  marker: Marker,
  changes: { session?: string; task?: string; recovery?: Recovery } = {},
) {
  const recovery = changes.recovery ?? marker.recovery;
  const resource = Buffer.from(JSON.stringify(recovery)).toString("base64");
  return await new Promise<number>((done, reject) => {
    const socket = createConnection({ host: "127.0.0.1", port: endpoint.port });
    let response = "";
    let settled = false;
    let deadline: ReturnType<typeof setTimeout> | undefined;
    const fail = (error: Error) => {
      if (settled) return;
      settled = true;
      if (deadline) clearTimeout(deadline);
      socket.destroy();
      reject(error);
    };
    deadline = setTimeout(
      () => fail(new Error("browser refusal handshake timed out")),
      5000,
    );
    socket.on("error", fail);
    socket.on("close", () => {
      if (!settled)
        fail(new Error("browser closed before a complete HTTP reply"));
    });
    socket.on("data", (chunk: Buffer) => {
      response += chunk.toString("latin1");
      if (response.length > 16_384) {
        fail(new Error("browser handshake response exceeded the bound"));
        return;
      }
      if (!response.includes("\r\n\r\n")) return;
      const status = /^HTTP\/1\.[01] (\d{3})(?: |\r\n)/.exec(response);
      if (!status) {
        fail(new Error("invalid browser handshake response"));
        return;
      }
      const code = Number(status[1]);
      if (code === 101) {
        fail(new Error("unexpected resource admission"));
        return;
      }
      settled = true;
      if (deadline) clearTimeout(deadline);
      socket.destroy();
      done(code);
    });
    socket.once("connect", () => {
      socket.write(
        [
          "GET /cdp HTTP/1.1",
          `Host: 127.0.0.1:${endpoint.port}`,
          "Upgrade: websocket",
          "Connection: Upgrade",
          "Sec-WebSocket-Version: 13",
          "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==",
          `Authorization: Bearer ${endpoint.token}`,
          `x-macos-computer-use-task: ${changes.task ?? marker.taskId}`,
          "x-macos-computer-use-content: 1",
          `x-macos-computer-use-session: ${changes.session ?? marker.recovery.lease.parentSessionId}`,
          `x-macos-computer-use-engine: ${endpoint.policyIdentity}`,
          `x-macos-computer-use-resource: ${resource}`,
          "",
          "",
        ].join("\r\n"),
      );
    });
  });
}

// A forged cleanup descriptor must not retire the legitimate resource either.
export async function refusedCleanup(endpoint: Endpoint, recovery: Recovery) {
  return await new Promise<number>((done, reject) => {
    const request = httpRequest(
      {
        hostname: "127.0.0.1",
        port: endpoint.port,
        path: "/resource-cleanup",
        method: "GET",
        headers: {
          Authorization: `Bearer ${endpoint.token}`,
          "x-macos-computer-use-resource": Buffer.from(
            JSON.stringify(recovery),
          ).toString("base64"),
        },
      },
      (response) => {
        response.resume();
        done(response.statusCode ?? 0);
      },
    );
    request.setTimeout(25_000, () =>
      request.destroy(new Error("cleanup refusal timed out")),
    );
    request.on("error", reject);
    request.end();
  });
}
export async function foreignSession(socket: string, session: string) {
  const result = await engine(socket, { method: "snapshot" }, session);
  assert.equal(result.error?.code, "session_owner_mismatch");
  return result;
}
export async function staleSession(socket: string, session: string) {
  const result = await engine(socket, { method: "snapshot" }, session);
  assert.equal(result.error?.code, "session_cleanup_pending");
  return result;
}
