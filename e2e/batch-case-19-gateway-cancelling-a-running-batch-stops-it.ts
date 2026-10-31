import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import type { Json } from "./batch.js";
import { gatewayDir } from "./socket-dir.js";
export async function scenario19(suiteContext: {
  reset: typeof import("./batch.js").reset;
  readState: typeof import("./batch.js").readState;
  env: typeof import("./batch.js").env;
  root: typeof import("./batch.js").root;
  app: typeof import("./batch.js").app;
  element: typeof import("./batch.js").element;
  cancelWaitMs: typeof import("./batch.js").cancelWaitMs;
  eventually: typeof import("./batch.js").eventually;
  nextStepMs: typeof import("./batch.js").nextStepMs;
}) {
  const {
    reset,
    readState,
    env,
    root,
    app,
    element,
    cancelWaitMs,
    eventually,
    nextStepMs,
  } = suiteContext;

  await reset();
  const start = await readState();
  // Executor's path: every call is a fresh stdio client of dist/gateway.js, which keeps the
  // session's server in its daemon, on this run's private socket directory.
  const gatewayEnv = {
    ...env,
    MACOS_COMPUTER_USE_GATEWAY_DIR: gatewayDir(),
  };
  const gatewayCall = async (
    name: string,
    args: Record<string, unknown>,
    signal?: AbortSignal,
  ) => {
    const front = new Client({ name: "batch-gateway-e2e", version: "1" });
    await front.connect(
      new StdioClientTransport({
        command: "node",
        args: [resolve(root, "dist/gateway.js")],
        env: gatewayEnv,
        stderr: "pipe",
      }),
    );
    try {
      return await front.callTool(
        { name, arguments: args },
        { timeout: 120000, signal },
      );
    } finally {
      await front.close().catch(() => {});
    }
  };
  const text = (result: Json) =>
    (result.content as { type: string; text?: string }[])
      .filter((item) => item.type === "text")
      .map((item) => item.text)
      .join("\n");
  let sessionId = "";
  try {
    const opened = await gatewayCall("session_open", {});
    sessionId = JSON.parse(text(opened)).session_id;
    const observed = await gatewayCall("macos_observe", {
      session_id: sessionId,
      app: app(),
    });
    // Element IDs belong to the gateway session's own server: read them from its observation.
    const observation = (observed.structuredContent as Json)?.data;
    assert.ok(observation?.observationId, text(observed).slice(0, 300));
    const observationId = observation.observationId;
    const increment = element(observation, "AXButton", "Increment");
    const controller = new AbortController();
    const pending = gatewayCall(
      "macos_batch",
      {
        session_id: sessionId,
        app: app(),
        observationId,
        steps: [
          { type: "click", elementId: increment.elementId },
          { type: "wait", ms: cancelWaitMs },
          { type: "click", elementId: increment.elementId },
        ],
      },
      controller.signal,
    ).catch((error) => error);
    await eventually(
      readState,
      (value) => value.count === start.count + 1,
      "first step ran through the gateway",
    );
    const firstAt = Date.now();
    await Bun.sleep(300);
    controller.abort();
    await pending;
    // Past the wait's end (a quiet period: only time shows a step that never ran).
    await Bun.sleep(
      Math.max(0, firstAt + cancelWaitMs + nextStepMs - Date.now()),
    );
    assert.equal(
      (await readState()).count,
      start.count + 1,
      "the step after the cancelled wait never ran",
    );
    return { sessionId };
  } finally {
    if (sessionId)
      await gatewayCall("session_close", { session_id: sessionId }).catch(
        () => {},
      );
    spawnSync("node", [resolve(root, "dist/gateway.js"), "--stop"], {
      env: gatewayEnv,
      timeout: 10000,
    });
  }
}
