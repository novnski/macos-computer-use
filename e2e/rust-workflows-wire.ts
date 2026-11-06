import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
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

// Fill the real host connection gate with owned, idle sockets. These do not send
// frames, so an engine_busy reply proves connection admission, not work admission.
//
// Peers open one at a time. macOS caps the listen queue at kern.ipc.somaxconn (128), the same
// size as the host limit, and the acceptor polls every 10 ms. A same-tick burst overflows that
// queue first: connect(2) fails with ECONNREFUSED, which Bun 1.3.8 reports as ENOENT even though
// the socket exists, and too few peers may remain to reach the limit. Any such failure stays in
// the receipt, and a socket that really vanished still fails this helper.
export async function saturateEngineConnections(socketPath: string) {
  const sockets: Socket[] = [];
  const maxPeers = 144; // Current host limit is 128; bounded slack covers other active peers.
  const started = performance.now();
  const receipt = {
    maxPeers,
    connected: 0,
    livePeersAtConfirmation: 0,
    busyResponses: 0,
    unexpectedClosures: 0,
    unexpectedReplies: 0,
    connectErrors: 0,
    firstConnectError: "" as string,
    socketPresentAtFirstConnectError: null as boolean | null,
    busyCode: "",
    busyMessage: "",
    confirmationCode: "",
    elapsedMs: 0,
  };
  let releasing = false;
  let firstBusy = false;
  let resolveBusy: (() => void) | undefined;
  let rejectBusy: ((error: Error) => void) | undefined;
  const busy = new Promise<void>((resolveBusyPromise, rejectBusyPromise) => {
    resolveBusy = resolveBusyPromise;
    rejectBusy = rejectBusyPromise;
  });
  const timer = setTimeout(
    () =>
      rejectBusy?.(
        new Error(
          `engine connection saturation was not observed: ${JSON.stringify(receipt)}`,
        ),
      ),
    2500,
  );
  const openPeers = async () => {
    for (let index = 0; index < maxPeers && !firstBusy && !releasing; index++) {
      const peer = createConnection(socketPath);
      sockets.push(peer);
      let connected = false,
        refused = false,
        reply = "";
      const settled = new Promise<void>((done) => {
        peer.once("connect", done);
        peer.once("error", () => done());
        peer.once("close", () => done());
      });
      peer.on("connect", () => {
        connected = true;
        receipt.connected++;
      });
      peer.on("data", (chunk) => {
        reply += String(chunk);
        if (reply.length > 4096) {
          receipt.unexpectedReplies++;
          if (!firstBusy) rejectBusy?.(new Error("oversized saturation reply"));
          peer.destroy();
          return;
        }
        const newline = reply.indexOf("\n");
        if (newline < 0 || refused) return;
        try {
          const value = JSON.parse(reply.slice(0, newline)) as {
            ok?: boolean;
            error?: { code?: string; message?: string };
          };
          assert.equal(value.ok, false);
          assert.equal(value.error?.code, "engine_busy");
          assert.equal(value.error?.message, "engine connection limit reached");
          refused = true;
          receipt.busyResponses++;
          receipt.busyCode = value.error?.code ?? "";
          receipt.busyMessage = value.error?.message ?? "";
          if (!firstBusy) {
            firstBusy = true;
            resolveBusy?.();
          }
          peer.destroy();
        } catch (error) {
          receipt.unexpectedReplies++;
          if (!firstBusy)
            rejectBusy?.(
              error instanceof Error ? error : new Error(String(error)),
            );
          peer.destroy();
        }
      });
      peer.on("error", (error) => {
        receipt.connectErrors++;
        if (!receipt.firstConnectError) {
          receipt.firstConnectError = String(error);
          receipt.socketPresentAtFirstConnectError = existsSync(socketPath);
        }
      });
      peer.on("close", () => {
        if (connected && !refused && !releasing) receipt.unexpectedClosures++;
      });
      await settled;
      await Bun.sleep(1);
    }
  };
  try {
    void openPeers().catch((error: unknown) =>
      rejectBusy?.(error instanceof Error ? error : new Error(String(error))),
    );
    await busy;
    clearTimeout(timer);
    // A second fresh peer must also receive the real connection-limit refusal while
    // the retained sockets are held, rather than trusting a transient busy event.
    const confirm = createConnection(socketPath);
    sockets.push(confirm);
    const confirmation = await new Promise<{
      ok?: boolean;
      error?: { code?: string; message?: string };
    }>((resolve, reject) => {
      let reply = "";
      const deadline = setTimeout(() => {
        confirm.destroy();
        reject(new Error("engine saturation confirmation timed out"));
      }, 1000);
      confirm.on("data", (chunk) => {
        reply += String(chunk);
        if (reply.length > 4096) {
          clearTimeout(deadline);
          reject(new Error("oversized saturation confirmation"));
          return;
        }
        const newline = reply.indexOf("\n");
        if (newline < 0) return;
        clearTimeout(deadline);
        try {
          resolve(JSON.parse(reply.slice(0, newline)));
        } catch (error) {
          reject(error);
        }
      });
      confirm.on("error", (error) => {
        clearTimeout(deadline);
        reject(error);
      });
    });
    assert.equal(confirmation.ok, false);
    assert.equal(confirmation.error?.code, "engine_busy");
    assert.equal(
      confirmation.error?.message,
      "engine connection limit reached",
    );
    receipt.confirmationCode = confirmation.error?.code ?? "";
    confirm.destroy();
    receipt.livePeersAtConfirmation = sockets.filter(
      (peer) => !peer.destroyed && !peer.connecting,
    ).length;
    receipt.elapsedMs = performance.now() - started;
    assert(receipt.livePeersAtConfirmation > 0, "owned idle peers remain held");
    assert.equal(
      receipt.unexpectedClosures,
      0,
      "no held peer disconnected during saturation",
    );
    assert.equal(
      receipt.unexpectedReplies,
      0,
      "only the actual connection-limit refusal is expected",
    );
    assert.notEqual(
      receipt.socketPresentAtFirstConnectError,
      false,
      "the engine socket stayed bound during saturation",
    );
    return Object.assign(
      () => {
        releasing = true;
        for (const peer of sockets) peer.destroy();
      },
      { receipt },
    );
  } catch (error) {
    receipt.elapsedMs = performance.now() - started;
    releasing = true;
    for (const peer of sockets) peer.destroy();
    throw new Error(
      `engine connection saturation failed: ${String(error)}; receipt=${JSON.stringify(receipt)}`,
    );
  } finally {
    clearTimeout(timer);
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
