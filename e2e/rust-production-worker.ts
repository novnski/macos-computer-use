// Production raw JSON transport E2E against the real app engine and fixture in rust-production.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { createConnection, type Socket } from "node:net";
import { resolve } from "node:path";
import { createInterface } from "node:readline";
import type { Readable, Writable } from "node:stream";
import { eventually, processEnv } from "./rust-action-settle-helpers.js";
import { socketPath } from "./socket-dir.js";

type Reply = {
  id: number;
  ok: boolean;
  result?: Record<string, unknown>;
  error?: { code: string; message: string };
  progress?: unknown;
};
function connection(input: Writable, output: Readable, records: unknown[]) {
  let sequence = 0;
  const pending = new Map<
    number,
    {
      resolve: (reply: Reply) => void;
      reject: (error: Error) => void;
      timer: ReturnType<typeof setTimeout>;
    }
  >();
  const lines = createInterface({ input: output });
  lines.on("line", (line) => {
    const reply = JSON.parse(line) as Reply;
    records.push(reply);
    if (reply.progress) return;
    const entry = pending.get(reply.id);
    if (!entry) return;
    clearTimeout(entry.timer);
    pending.delete(reply.id);
    entry.resolve(reply);
  });
  output.on("close", () => {
    for (const entry of pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(new Error("raw worker disconnected"));
    }
    pending.clear();
    lines.close();
  });
  return {
    call(method: string, args: Record<string, unknown> = {}, nested = false) {
      const id = ++sequence;
      return new Promise<Reply>((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error(`worker timeout ${method}`));
        }, 30000);
        pending.set(id, { resolve, reject, timer });
        input.write(
          `${JSON.stringify(nested ? { id, method, args } : { id, method, ...args })}\n`,
        );
      });
    },
    close() {
      input.end();
      lines.close();
    },
  };
}
async function socketClient(path: string, records: unknown[]) {
  const socket = await new Promise<Socket>((resolve, reject) => {
    const socket = createConnection(path);
    socket.once("connect", () => resolve(socket));
    socket.once("error", reject);
  });
  return { socket, ...connection(socket, socket, records) };
}

export async function verifyProductionWorker(
  root: string,
  engineSocket: string,
  appPid: number,
  evidencePath: string,
) {
  assert.equal(process.env.MACOS_COMPUTER_USE_E2E_VM, "1");
  const binary = resolve(root, "dist/mcu-server"),
    records: unknown[] = [];
  const env = {
    ...processEnv(),
    MACOS_COMPUTER_USE_ENGINE_SOCKET: engineSocket,
    MACOS_COMPUTER_USE_MIGRATION_PROBE: "0",
    MACOS_COMPUTER_USE_RUST_CONNECTED_SERVER: "1",
    MACOS_COMPUTER_USE_LOG_STDERR: "0",
  };
  const child = spawn(binary, ["--worker-stdio"], {
    env,
    stdio: ["pipe", "pipe", "pipe"],
  });
  let stderr = "";
  child.stderr.on("data", (chunk) => {
    stderr += String(chunk);
  });
  const stdio = connection(child.stdin, child.stdout, records);
  let failure: unknown;
  let daemon: ReturnType<typeof spawn> | undefined;
  let first: Awaited<ReturnType<typeof socketClient>> | undefined;
  let second: Awaited<ReturnType<typeof socketClient>> | undefined;
  try {
    const ping = await stdio.call("ping");
    assert.equal(ping.ok, true, JSON.stringify(ping));
    assert.equal(ping.result?.runtime, "rust");
    assert.equal(ping.result?.transport, "worker-json");
    assert.equal(ping.result?.serverPid, child.pid);
    assert.notEqual(ping.result?.pid, child.pid);
    assert.match(String(ping.result?.serverBuildId), /^[0-9a-f]{64}$/);
    const permission = await stdio.call("permissions", {}, true);
    assert.equal(permission.ok, true, JSON.stringify(permission));
    assert.match(String(permission.result?.buildId), /^[0-9a-f]{64}$/);
    assert.notEqual(
      permission.result?.pid,
      child.pid,
      "identity belongs to the app engine",
    );
    const observed = await stdio.call("observe", { app: String(appPid) });
    assert.equal(observed.ok, true, JSON.stringify(observed));
    assert.ok(Array.isArray(observed.result?.elements));
    const screenshot = await stdio.call("screenshot", {
      app: String(appPid),
      image: { maxLongEdge: 256 },
    });
    assert.equal(screenshot.ok, true, JSON.stringify(screenshot));
    assert.ok(
      Buffer.from(String(screenshot.result?.data), "base64").length > 0,
    );
    const waiting = stdio.call("wait", {
      conditions: [
        {
          kind: "file",
          path: "/never-created-mcu-worker-e2e",
          state: "exists",
        },
      ],
      timeoutMs: 10000,
      progress: true,
    });
    const readWhileWaiting = await stdio.call("permissions");
    assert.equal(readWhileWaiting.ok, true);
    stdio.close();
    await waiting.catch(() => {});
    await eventually(
      async () => child.exitCode !== null || child.signalCode !== null,
      Boolean,
      "raw worker stdio closed",
    );
    assert.equal(child.exitCode, 0, stderr);
    const path = socketPath("production-worker.sock");
    daemon = spawn(binary, ["--daemon", path], {
      env,
      stdio: ["ignore", "ignore", "pipe"],
    });
    daemon.stderr?.on("data", (chunk) => {
      stderr += String(chunk);
    });
    await eventually(
      async () => existsSync(path),
      Boolean,
      "production worker daemon ready",
    );
    first = await socketClient(path, records);
    second = await socketClient(path, records);
    const state = await first.call("observe", { app: String(appPid) });
    assert.equal(state.ok, true, JSON.stringify(state));
    const elements = state.result?.elements as {
      elementId: string;
      title: string;
    }[];
    const increment = elements.find((row) => row.title === "Increment");
    assert.ok(increment);
    const foreign = await second.call("act", {
      operation: "click",
      observationId: state.result?.observationId,
      elementId: increment.elementId,
    });
    assert.equal(
      foreign.ok,
      false,
      "a daemon sibling cannot use another connection's observation",
    );
    assert.match(String(foreign.error?.code), /foreign|stale|observation/);
    const shutdown = await second.call("shutdown_if_idle");
    assert.equal(
      shutdown.ok,
      false,
      "live sibling prevents daemon/app shutdown",
    );
    assert.equal(shutdown.error?.code, "active_sessions");
    assert.equal(
      (await first.call("permissions")).ok,
      true,
      "busy shutdown preserves sibling connection",
    );
    first.close();
    second.close();
    first = undefined;
    second = undefined;
  } catch (error) {
    failure = error;
  } finally {
    first?.close();
    second?.close();
    if (child.exitCode === null && child.signalCode === null)
      child.kill("SIGTERM");
    if (daemon && daemon.exitCode === null && daemon.signalCode === null) {
      daemon.kill("SIGTERM");
      await eventually(
        async () => daemon?.exitCode !== null || daemon?.signalCode !== null,
        Boolean,
        "raw daemon stopped",
      ).catch((error) => {
        failure ??= error;
      });
    }
    await writeFile(
      evidencePath,
      `${JSON.stringify({ outcome: failure ? "failed" : "passed", failure: failure ? String(failure) : undefined, stderr, records }, null, 2)}\n`,
    );
  }
  if (failure) throw failure;
}
