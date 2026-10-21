import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createConnection } from "node:net";
import type { Client } from "@modelcontextprotocol/client";
import type { harness } from "./rust-workflows-harness.js";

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
