// Test-side protocol faults around the real native engine. No product synchronization hooks.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createConnection, createServer, type Socket } from "node:net";
import { resolve } from "node:path";
import { socketPath } from "./socket-dir.js";

export type DriverReply = {
  ok: boolean;
  traceId?: string;
  data?: { method: string; data: unknown };
  error?: { code: string; outcome: string; message: string };
};

export function driverCall(
  root: string,
  socket: string,
  session: string,
  request: Record<string, unknown>,
  maxFrameBytes?: number,
  preflightPid?: number,
) {
  const child = spawn(resolve(root, "dist/rm044-transport-fixture"), [], {
    env: process.env,
    stdio: ["pipe", "pipe", "pipe"],
    timeout: 20_000,
  });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk) => {
    stdout += String(chunk);
  });
  child.stderr.on("data", (chunk) => {
    stderr = `${stderr}${String(chunk)}`.slice(-8000);
  });
  // A request can finish while its test-side cancellation is being written. Keep that pipe
  // failure inside the recorded process verdict rather than an unhandled EventEmitter error.
  child.stdin.on("error", (error) => {
    stderr = `${stderr}\nstdin: ${String(error)}`.slice(-8000);
  });
  const reply = new Promise<DriverReply>((done, reject) => {
    child.once("error", reject);
    child.once("close", (code, signal) => {
      try {
        assert.equal(code, 0, `transport driver ${signal}: ${stderr}`);
        done(JSON.parse(stdout));
      } catch (error) {
        reject(error);
      }
    });
  });
  void reply.catch(() => {});
  child.stdin.write(
    `${JSON.stringify({ socket, session, request, maxFrameBytes, preflightPid })}\n`,
  );
  return { child, reply };
}

export async function faultProxy(
  target: string,
  method: "menu_invoke" | "system_action",
  fault: "drop" | "too_large" | "wrong_kind" | "forward",
) {
  // Distinct compact names stay inside the existing checked private socket directory.
  const methodCode = method === "menu_invoke" ? "m" : "s";
  const faultCode = {
    drop: "d",
    too_large: "l",
    wrong_kind: "w",
    forward: "f",
  }[fault];
  const path = socketPath(`r44-${methodCode}-${faultCode}.sock`);
  const sockets = new Set<Socket>();
  const receipts: {
    request: unknown;
    nativeReply: unknown;
    nativeBytes: number;
    fault: string;
  }[] = [];
  const failures: string[] = [];
  const proxy = createServer((client) => {
    const upstream = createConnection(target);
    sockets.add(client);
    sockets.add(upstream);
    let input = "";
    let output = "";
    let request: { id?: string; request?: { method: string } } | undefined;
    client.on("data", (chunk) => {
      input += String(chunk);
      if (!input.includes("\n")) return;
      try {
        request = JSON.parse(input);
        upstream.write(input);
        input = "";
      } catch (error) {
        failures.push(String(error));
        client.destroy();
      }
    });
    upstream.on("data", (chunk) => {
      output += String(chunk);
      if (!output.includes("\n")) return;
      try {
        if (request?.request?.method === method) {
          receipts.push({
            request,
            nativeReply: JSON.parse(output),
            nativeBytes: Buffer.byteLength(output),
            fault,
          });
          if (fault === "drop") client.destroy();
          else if (fault === "wrong_kind")
            client.end(
              `${JSON.stringify({
                id: request.id,
                ok: true,
                data: { method: "session_disconnected" },
              })}\n`,
            );
          else if (fault === "too_large")
            client.end(
              `${JSON.stringify({
                id: request.id,
                ok: false,
                error: {
                  code: "engine_reply_too_large",
                  message: "test-side reply-limit fault after native delivery",
                  outcome: "error",
                },
              })}\n`,
            );
          else client.end(output);
        } else client.end(output);
      } catch (error) {
        failures.push(String(error));
        client.destroy();
      }
    });
    client.on("close", () => {
      sockets.delete(client);
      upstream.destroy();
    });
    upstream.on("close", () => {
      sockets.delete(upstream);
      client.end();
    });
    client.on("error", () => upstream.destroy());
    upstream.on("error", (error) => {
      failures.push(String(error));
      client.destroy();
    });
  });
  await new Promise<void>((done, reject) => {
    proxy.once("error", reject);
    proxy.listen(path, done);
  });
  return {
    path,
    receipts,
    failures,
    async close() {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((done) => proxy.close(() => done()));
    },
  };
}
