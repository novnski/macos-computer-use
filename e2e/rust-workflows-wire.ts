import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { Socket } from "node:net";
import { createConnection, createServer } from "node:net";
import type { Client } from "@modelcontextprotocol/client";
import { resultText } from "./rust-action-settle-helpers.js";
import type { harness } from "./rust-workflows-harness.js";
import { socketPath as privateSocketPath } from "./socket-dir.js";

// Forward real AX requests, but lose the batch reply after it has come back from the native
// engine. This proves that a transport error cannot imply the native action was not sent.
export async function lostReplyScenario(
  h: Awaited<ReturnType<typeof harness>>,
  targetSocket: string,
) {
  const proxySocket = privateSocketPath("workflow-lost-reply.sock");
  const sockets = new Set<Socket>();
  const proxy = createServer((client) => {
    const upstream = createConnection(targetSocket);
    sockets.add(client);
    sockets.add(upstream);
    let frame = "";
    let dropReply = false;
    client.on("data", (chunk) => {
      frame += String(chunk);
      if (!frame.includes("\n")) return;
      const request = JSON.parse(frame) as { request?: { method: string } };
      dropReply = request.request?.method === "batch";
      upstream.write(frame);
      frame = "";
    });
    upstream.on("data", (chunk) => {
      if (dropReply) client.destroy();
      else client.write(chunk);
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
    upstream.on("error", () => client.destroy());
  });
  await new Promise<void>((resolveListening, reject) => {
    proxy.once("error", reject);
    proxy.listen(proxySocket, resolveListening);
  });
  try {
    await h.reset();
    const client = await h.connect("lost-reply", {
      MACOS_COMPUTER_USE_ENGINE_SOCKET: proxySocket,
    });
    const observation = await h.observe(client);
    const result = await h.call(client, "mcu_rust_batch", {
      observation_id: observation.observationId,
      steps: [{ kind: "press", identifier: "batch.increment" }],
    });
    assert.equal(result.isError, true);
    assert.match(resultText(result), /delivery is unknown.*do not replay/);
    assert.equal((await h.readState()).count, 1);
    h.scenarios.push({
      scenario: "lost native batch reply preserves unknown delivery",
      refusal: resultText(result),
    });
    await client.close();
  } finally {
    for (const socket of sockets) socket.destroy();
    await new Promise<void>((resolveClosed) =>
      proxy.close(() => resolveClosed()),
    );
  }
}

// The active batch owns the eighth host slot. Seven unfinished frames make a separate
// cancellation connection hit admission refusal before the host can parse its message.
export async function saturateEngineConnections(socketPath: string) {
  const sockets: Socket[] = [];
  try {
    for (let index = 0; index < 7; index++) {
      await new Promise<void>((resolveConnected, reject) => {
        const socket = createConnection(socketPath);
        sockets.push(socket);
        socket.once("connect", resolveConnected);
        socket.once("error", reject);
      });
    }
    const busy = await new Promise<{ error?: { code: string } }>(
      (resolveReply, reject) => {
        const probe = createConnection(socketPath);
        sockets.push(probe);
        let reply = "";
        const timer = setTimeout(() => {
          probe.destroy();
          reject(new Error("engine connection saturation was not observed"));
        }, 3000);
        probe.on("data", (chunk) => {
          reply += String(chunk);
          if (!reply.includes("\n")) return;
          clearTimeout(timer);
          probe.destroy();
          try {
            resolveReply(JSON.parse(reply.slice(0, reply.indexOf("\n"))));
          } catch (error) {
            reject(error);
          }
        });
        probe.on("error", (error) => {
          clearTimeout(timer);
          reject(error);
        });
      },
    );
    assert.equal(busy.error?.code, "engine_busy");
    return () => {
      for (const socket of sockets) socket.destroy();
    };
  } catch (error) {
    for (const socket of sockets) socket.destroy();
    throw error;
  }
}

// A frame accepted after its absolute deadline must not restart its relative budget. The real
// native fixture proves no delivery, and the same observation must remain usable afterward.
export async function expiredWireScenario(
  h: Awaited<ReturnType<typeof harness>>,
  remote: Client,
  socketPath: string,
) {
  await h.reset();
  const observation = await h.observe(remote);
  const payload = {
    op: "call",
    id: randomUUID(),
    trace: { traceId: randomUUID(), spanId: randomUUID() },
    session_id: "rust-workflow-expired-frame",
    timeout_ms: 1000,
    deadline_monotonic_ns: 0,
    request: {
      method: "batch",
      observationId: observation.observationId,
      timeoutMs: 1000,
      steps: [{ kind: "press", identifier: "batch.increment" }],
    },
  };
  const response = await new Promise<{ ok: boolean; error?: { code: string } }>(
    (resolveReply, reject) => {
      const socket = createConnection(socketPath);
      let reply = "";
      const timer = setTimeout(() => {
        socket.destroy();
        reject(new Error("expired engine frame did not return"));
      }, 3000);
      socket.on("connect", () => socket.write(`${JSON.stringify(payload)}\n`));
      socket.on("data", (chunk) => {
        reply += String(chunk);
        if (!reply.includes("\n")) return;
        clearTimeout(timer);
        socket.end();
        try {
          resolveReply(JSON.parse(reply.slice(0, reply.indexOf("\n"))));
        } catch (error) {
          reject(error);
        }
      });
      socket.on("error", (error) => {
        clearTimeout(timer);
        reject(error);
      });
    },
  );
  assert.equal(response.ok, false);
  assert.equal(response.error?.code, "request_timeout");
  assert.equal((await h.readState()).count, 0);
  const usable = await h.report(remote, "mcu_rust_batch", observation, [
    { kind: "press", identifier: "batch.increment" },
  ]);
  assert.equal(usable.status, "completed");
  assert.equal((await h.readState()).count, 1);
  h.scenarios.push({
    scenario: "expired queued engine frame sends no input",
    response,
  });
}
