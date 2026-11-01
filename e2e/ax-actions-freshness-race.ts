// VM-only real-engine race: delay an actual read response while a second session mutates.
import assert from "node:assert/strict";
import { chmod, writeFile } from "node:fs/promises";
import { createConnection, createServer, type Socket } from "node:net";
import { resolve } from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { productLaunch } from "../scripts/product-entrypoints.js";
import type { Observation, Reply } from "./ax-actions.js";
import { TrackedStdio } from "./rust-browser-resource-support.js";
import { socketPath } from "./socket-dir.js";

async function delayedReadProxy(path: string, engine: string) {
  const sockets = new Set<Socket>();
  let armed = false;
  let used = false;
  let releaseHeld: (() => void) | undefined;
  let resolveHeld: ((id: string) => void) | undefined;
  let rejectHeld: ((error: Error) => void) | undefined;
  const held = new Promise<string>((resolve, reject) => {
    resolveHeld = resolve;
    rejectHeld = reject;
  });
  void held.catch(() => {});
  const server = createServer((client) => {
    const upstream = createConnection(engine);
    sockets.add(client);
    sockets.add(upstream);
    let request = "";
    let response = "";
    let parsed = false;
    let delay = false;
    let released = false;
    client.on("error", () => upstream.destroy());
    upstream.on("error", (error) => {
      if (delay && !released) rejectHeld?.(error);
      client.destroy();
    });
    client.on("close", () => {
      sockets.delete(client);
      upstream.destroy();
    });
    upstream.on("close", () => {
      sockets.delete(upstream);
      if (!delay || released) client.end();
    });
    client.on("data", (chunk) => {
      if (!parsed) {
        request += String(chunk);
        if (request.length > 2_000_000) {
          client.destroy();
          return;
        }
        const line = request.indexOf("\n");
        if (line >= 0) {
          parsed = true;
          try {
            const frame = JSON.parse(request.slice(0, line));
            if (armed && !used && frame.request?.method === "perceive") {
              used = true;
              delay = true;
            }
          } catch {
            client.destroy();
            return;
          }
          request = "";
        }
      }
      upstream.write(chunk);
    });
    upstream.on("data", (chunk) => {
      if (!delay) {
        client.write(chunk);
        return;
      }
      response += String(chunk);
      if (response.length > 8_000_000) {
        rejectHeld?.(new Error("engine response exceeded bound"));
        client.destroy();
        return;
      }
      const line = response.indexOf("\n");
      if (line < 0 || releaseHeld) return;
      try {
        const frame = JSON.parse(response.slice(0, line));
        const id = frame.data?.data?.observation?.observationId;
        assert.equal(
          frame.ok,
          true,
          "proxy holds a real successful engine read",
        );
        assert.match(id, /^[0-9a-f-]{36}$/);
        releaseHeld = () => {
          if (!released) {
            released = true;
            client.end(response);
          }
        };
        resolveHeld?.(id);
      } catch (error) {
        rejectHeld?.(error instanceof Error ? error : new Error(String(error)));
        client.destroy();
      }
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(path, resolve);
  });
  return {
    arm() {
      armed = true;
    },
    async held() {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        return await Promise.race([
          held,
          new Promise<never>((_, reject) => {
            timer = setTimeout(
              () => reject(new Error("engine read was not intercepted")),
              15000,
            );
          }),
        ]);
      } finally {
        if (timer) clearTimeout(timer);
      }
    },
    release() {
      releaseHeld?.();
    },
    async close() {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

export async function verifyDelayedLookRace(context: {
  root: string;
  socket: string;
  workerApp: string;
  dir: string;
  app: () => string;
  observe: () => Promise<Observation>;
  ok: (
    name: string,
    args?: Record<string, unknown>,
  ) => Promise<Record<string, unknown>>;
  state: () => Promise<{ invocations: { name: string }[] }>;
  ranAfter: (count: number, name: string) => Promise<{ name: string }[]>;
}) {
  const { root, socket, workerApp, dir, app, observe, ok, state, ranAfter } =
    context;
  const evidence: Record<string, unknown> = {
    proxyKernelPeer: "suite process",
  };
  const initial = await observe();
  const windowId = (initial as unknown as { windows: { windowId: number }[] })
    .windows[0].windowId;
  const proxyPath = socketPath("freshness-race.sock.engine");
  const proxyWorkerPath = proxyPath.slice(0, -".engine".length);
  const client = new Client({ name: "freshness-delayed-read", version: "1" });
  const launch = productLaunch(root, "mcp", {
    ...process.env,
    MACOS_COMPUTER_USE_APP_PATH: workerApp,
    MACOS_COMPUTER_USE_SOCKET_PATH: proxyWorkerPath,
    MACOS_COMPUTER_USE_ENGINE_SOCKET: proxyPath,
    MACOS_COMPUTER_USE_STRUCTURED_CONTENT: "on",
  });
  const proxy = await delayedReadProxy(proxyPath, `${socket}.engine`);
  try {
    await chmod(proxyPath, 0o600);
  } catch (error) {
    await proxy.close();
    throw error;
  }
  // Keep the actual CLI entrypoint and capture its real exit code/signal; the shared
  // test transport begins draining stderr as soon as the child is spawned (16k cap).
  const transport = new TrackedStdio(launch.command, launch.env, launch.args);
  let phase = "connecting";
  let connected = false;
  let preconnectStderr = Buffer.alloc(0);
  let preconnectBytes = 0;
  let childClosed:
    | { at: number; code: number | null; signal: NodeJS.Signals | null }
    | undefined;
  let markClosed: (() => void) | undefined;
  const childClose = new Promise<void>((resolveClose) => {
    markClosed = resolveClose;
  });
  const start = transport.start.bind(transport);
  transport.start = async () => {
    const starting = start();
    const child = transport.child;
    child?.stderr.on("data", (chunk: Buffer) => {
      if (connected) return;
      preconnectBytes += chunk.length;
      const remaining = 16000 - preconnectStderr.length;
      if (remaining > 0)
        preconnectStderr = Buffer.concat([
          preconnectStderr,
          chunk.subarray(0, remaining),
        ]);
    });
    child?.once("close", (code, signal) => {
      childClosed = { at: Date.now(), code, signal };
      markClosed?.();
    });
    await starting;
  };
  transport.onclose = () => {
    evidence.transportClosed = { at: Date.now(), phase };
  };
  let pending: Promise<Awaited<ReturnType<Client["callTool"]>>> | undefined;
  let primaryFailed = false;
  let primaryFailure: unknown;
  const cleanupErrors: string[] = [];
  try {
    await client.connect(transport);
    connected = true;
    phase = "connected";
    proxy.arm();
    pending = client.callTool(
      {
        name: "macos_observe",
        arguments: { app: app(), limit: 50, format: "json" },
      },
      { timeout: 30000 },
    );
    void pending.catch(() => {});
    const staleId = await proxy.held();
    evidence.staleId = staleId;
    const before = (await state()).invocations.length;
    const raised = await ok("macos_window", {
      app: app(),
      operation: "raise",
      windowId,
    });
    evidence.raise = raised;
    assert.equal(
      raised.dispatched,
      true,
      "second session dispatched real window mutation",
    );
    proxy.release();
    const oldLook = await pending;
    evidence.delayedResultWasError = oldLook.isError === true;
    const menuPath = ["Actions", "Delegate Command"];
    const oldId = await client.callTool({
      name: "macos_menu",
      arguments: { action: "invoke", observationId: staleId, path: menuPath },
    });
    const oldError = (oldId.structuredContent as Reply | undefined)?.error;
    evidence.oldError = oldError;
    assert.equal(oldId.isError, true);
    assert.equal(oldError?.code, "stale_observation");
    assert.equal((await state()).invocations.length, before);
    const gated = await client.callTool({
      name: "macos_menu",
      arguments: { action: "invoke", app: app(), path: menuPath },
    });
    const gateError = (gated.structuredContent as Reply | undefined)?.error;
    evidence.gateError = gateError;
    assert.equal(gated.isError, true);
    assert.equal(gateError?.code, "observation_required");
    assert.equal(
      (await state()).invocations.length,
      before,
      "delayed old look did not clear gate",
    );
    const fresh = await client.callTool({
      name: "macos_observe",
      arguments: { app: app(), format: "json" },
    });
    assert.notEqual(fresh.isError, true, "freshly published look succeeds");
    const recovery = await client.callTool({
      name: "macos_menu",
      arguments: { action: "invoke", app: app(), path: menuPath },
    });
    assert.notEqual(
      recovery.isError,
      true,
      "new look clears only this session's gate",
    );
    const ran = await ranAfter(before, "delegate");
    assert.deepEqual(
      ran.map((entry) => entry.name),
      ["delegate"],
    );
    evidence.ran = ran;
  } catch (error) {
    primaryFailed = true;
    primaryFailure = error;
    evidence.failure = String(error);
  } finally {
    try {
      proxy.release();
    } catch (error) {
      cleanupErrors.push(`proxy release: ${String(error)}`);
    }
    await pending?.catch(() => {});
    evidence.phaseBeforeCleanup = phase;
    phase = "closing";
    const closeTask = client.close().catch((error) => {
      cleanupErrors.push(String(error));
    });
    await Promise.race([closeTask, Bun.sleep(5000)]);
    const child = transport.child;
    if (child && child.exitCode === null && child.signalCode === null) {
      // Only the child spawned for this test; close() was already bounded by the helper.
      try {
        if (!child.kill("SIGTERM"))
          cleanupErrors.push("owned child SIGTERM was not sent");
      } catch (error) {
        cleanupErrors.push(`owned child SIGTERM: ${String(error)}`);
      }
      await Promise.race([childClose, Bun.sleep(2000)]);
      if (child.exitCode === null && child.signalCode === null) {
        try {
          if (!child.kill("SIGKILL"))
            cleanupErrors.push("owned child SIGKILL was not sent");
        } catch (error) {
          cleanupErrors.push(`owned child SIGKILL: ${String(error)}`);
        }
      }
    }
    if (child && !childClosed)
      await Promise.race([childClose, Bun.sleep(2000)]);
    if (child && !childClosed)
      cleanupErrors.push(
        "owned child close was not observed within the cleanup budget",
      );
    evidence.child = {
      pid: child?.pid ?? null,
      connectSucceeded: connected,
      close: childClosed ?? null,
      exit: transport.exit ?? null,
      preconnectStderr: preconnectStderr.toString("utf8"),
      preconnectBytes,
      preconnectTruncated: preconnectBytes > preconnectStderr.length,
      stderrTail: transport.stderr,
      stderrTailLimitChars: 16000,
      stderrComplete: child?.stderr.readableEnded === true,
      cleanupErrors,
    };
    try {
      await proxy.close();
    } catch (error) {
      cleanupErrors.push(`proxy close: ${String(error)}`);
    }
    try {
      await writeFile(
        resolve(dir, "freshness-race.json"),
        JSON.stringify(evidence, null, 2),
        { mode: 0o600 },
      );
    } catch (error) {
      const message = `freshness race receipt write failed: ${String(error)}`;
      cleanupErrors.push(message);
      console.error(message);
    }
  }
  if (primaryFailed) throw primaryFailure;
  if (cleanupErrors.length)
    throw new Error(
      `freshness race cleanup failed: ${cleanupErrors.join("; ")}`,
    );
  return evidence;
}
