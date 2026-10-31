// Failure inventory (before the fix): reset or timeout can start a cell already queued behind
// the interrupted one; MCP cancellation can leave a queued cell runnable; closing a native
// connection can reconnect and dispatch its queued requests. Fresh requests must still work.
// Exercises the real MCP server and, with --native, the signed native worker; no mock transport.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { productLaunch } from "../scripts/product-entrypoints.js";
import { NativeWorker } from "../src/native.js";
import { socketPath } from "./socket-dir.js";
import { stageTestWorker } from "./test-worker.js";

const root = resolve(import.meta.dir, "..");
const directory = resolve(root, `artifacts/cancellation-${Date.now()}`);
await mkdir(directory, { recursive: true });
const records: unknown[] = [];
let outcome = "failed";
const client = new Client({ name: "cancellation-e2e", version: "1" });
// A private socket even though these cells never reach the worker: a test process never uses
// the user's own (docs/FAILURE-CONTRACT.md).
const transport = new StdioClientTransport({
  ...productLaunch(root, "mcp", {
    ...process.env,
    MACOS_COMPUTER_USE_SOCKET_PATH: socketPath(),
  } as Record<string, string>),
  stderr: "pipe",
});
const native = new NativeWorker();
const waitForFile = async (path: string) => {
  const deadline = Date.now() + 5000;
  while (!existsSync(path) && Date.now() < deadline) await sleep(20);
  assert.ok(existsSync(path), `cell started: ${path}`);
};
const js = (code: string, timeout_ms = 5000) =>
  client.callTool({ name: "js", arguments: { code, timeout_ms } });
try {
  await client.connect(transport);
  for (const mode of ["reset", "timeout", "cancel"] as const) {
    const started = resolve(directory, `${mode}-started`);
    const forbidden = resolve(directory, `${mode}-forbidden`);
    const active = js(
      `require('fs').writeFileSync(${JSON.stringify(started)}, 'started'); await new Promise(r => setTimeout(r, 1200));`,
      mode === "timeout" ? 700 : 5000,
    );
    await waitForFile(started);
    const controller = new AbortController();
    const queued = client
      .callTool(
        {
          name: "js",
          arguments: {
            code: `require('fs').writeFileSync(${JSON.stringify(forbidden)}, 'dispatched');`,
          },
        },
        { signal: controller.signal },
      )
      .then(
        (result) => ({ result }),
        (error: unknown) => ({ error: String(error) }),
      );
    // MCP messages are processed in order; give the server time to queue this request.
    await sleep(150);
    if (mode === "reset")
      await client.callTool({ name: "js_reset", arguments: {} });
    if (mode === "cancel") controller.abort();
    const [activeResult, queuedResult] = await Promise.all([active, queued]);
    await sleep(100);
    records.push({
      mode,
      activeResult,
      queuedResult,
      dispatched: existsSync(forbidden),
    });
    assert.equal(
      existsSync(forbidden),
      false,
      `${mode}: invalidated queued cell must not run`,
    );
    if ("result" in queuedResult)
      assert.equal(queuedResult.result.isError, true);
    const fresh = await js("nodeRepl.write('fresh-cell')");
    assert.ok(!fresh.isError && JSON.stringify(fresh).includes("fresh-cell"));
  }
  // Cancelling an already running cell must stop its later effects, not just its response.
  const started = resolve(directory, "active-cancel-started");
  const forbidden = resolve(directory, "active-cancel-forbidden");
  const controller = new AbortController();
  const active = client
    .callTool(
      {
        name: "js",
        arguments: {
          code: `require('fs').writeFileSync(${JSON.stringify(started)}, 'started'); await new Promise(r => setTimeout(r, 700)); require('fs').writeFileSync(${JSON.stringify(forbidden)}, 'dispatched');`,
        },
      },
      { signal: controller.signal },
    )
    .then(
      (result) => ({ result }),
      (error: unknown) => ({ error: String(error) }),
    );
  await waitForFile(started);
  controller.abort();
  const cancelled = await active;
  await sleep(800);
  records.push({
    mode: "active-cancel",
    cancelled,
    dispatched: existsSync(forbidden),
  });
  assert.equal(
    existsSync(forbidden),
    false,
    "cancelled active cell must not keep running",
  );
  assert.ok(!(await js("nodeRepl.write('fresh-after-cancel')")).isError);
  if (process.argv.includes("--native")) {
    await stageTestWorker(root);
    process.env.MACOS_COMPUTER_USE_WORKER_MODE = "stdio";
    // File waits need no Accessibility or Screen Recording and touch only this artifact folder.
    await native.request("permissions");
    const waiting = native
      .request("wait", {
        conditions: [
          {
            kind: "file",
            path: resolve(directory, "never-created"),
            state: "exists",
          },
        ],
        timeoutMs: 10000,
        observe: false,
      })
      .catch((error: Error) => ({ error: error.message }));
    // A wait runs beside the connection's other requests (docs/features/waits.md item 30).
    await sleep(200);
    const besideStarted = Date.now();
    await native.request("list_apps");
    const besideMs = Date.now() - besideStarted;
    assert.ok(besideMs < 3000, `answered during the wait after ${besideMs} ms`);
    // Requests queued behind another request are still discarded when the connection closes.
    const settle = (request: Promise<unknown>) =>
      request.then(
        (result) => ({ result }),
        (error: Error) => ({ error: error.message }),
      );
    const ahead = settle(native.request("list_apps"));
    const queued = settle(native.request("list_apps"));
    native.close();
    const result = await queued;
    const waited = await waiting;
    records.push({
      mode: "native-close",
      besideMs,
      waiting: waited,
      ahead: await ahead,
      queued: result,
    });
    assert.ok(
      "error" in result,
      "closing native transport must discard its queued request",
    );
    assert.ok(
      "error" in waited,
      "closing native transport ends the wait in flight",
    );
    assert.ok(
      (await native.request("permissions")).buildId,
      "new native requests recover",
    );
  }
  outcome = "passed";
} finally {
  native.close();
  await client.close();
  await writeFile(
    resolve(directory, "result.json"),
    JSON.stringify({ outcome, records }, null, 2),
  );
  console.log(JSON.stringify({ outcome, artifact: directory }));
}
