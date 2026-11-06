// VM-only: freshness gates between sessions, proven on one engine. Each embedded migration probe
// owns a private engine, so two of them share no look registry and neither assertion below could
// mean anything there. An app-owned host is the production shape: one engine, many sessions.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import type { Client } from "@modelcontextprotocol/client";
import {
  eventually,
  processEnv,
  resultText,
  type ToolResponse,
} from "./rust-action-settle-helpers.js";
import { appBinary, privateEngineEnvironment } from "./rust-environment.js";
import type { harness } from "./rust-workflows-harness.js";
import { socketPath } from "./socket-dir.js";

// The MCP envelopes are dynamic and are checked below before use.
// biome-ignore lint/suspicious/noExplicitAny: workflow results are heterogeneous JSON.
type Json = any;
function decode(
  response: ToolResponse & { structuredContent?: unknown },
): Json {
  const body = response.structuredContent ?? JSON.parse(resultText(response));
  return (body as Json).data ?? body;
}

async function scenarios(
  h: Awaited<ReturnType<typeof harness>>,
  a: Client,
  b: Client,
  receipt: (phase: string, value: unknown) => Promise<void>,
) {
  // A fully completed batch with a confirmed change must not invent a new gate for another session.
  await h.reset();
  await h.observe(b);
  let fresh = await h.observe(a);
  let increment = fresh.elements.find(
    (item) => item.identifier === "batch.increment",
  );
  assert.ok(increment);
  const completed = await h.call(a, "macos_batch", {
    app: String(h.fixture.pid),
    observationId: fresh.observationId,
    steps: [{ type: "click", elementId: increment.id }],
  });
  assert.notEqual(completed.isError, true, resultText(completed));
  const completedData = decode(completed);
  assert.equal(completedData.status, "completed");
  assert.equal(completedData.steps[0].effect.kind, "changed");
  assert.equal(completedData.requiresObservation, true);
  const allowed = await h.call(b, "macos_menu", {
    action: "invoke",
    app: String(h.fixture.pid),
    path: ["Workflow", "Increment via menu"],
  });
  assert.notEqual(allowed.isError, true, resultText(allowed));
  assert.equal((await h.readState()).count, 2);
  await receipt("confirmed-batch-other-session", {
    completed: completedData,
    menu: decode(allowed),
  });

  // A stopped batch after a dispatched step does require a new public look per session.
  await h.reset();
  await h.observe(b);
  fresh = await h.observe(a);
  increment = fresh.elements.find(
    (item) => item.identifier === "batch.increment",
  );
  assert.ok(increment);
  const stoppedBatch = await h.call(a, "macos_batch", {
    app: String(h.fixture.pid),
    observationId: fresh.observationId,
    steps: [
      {
        type: "click",
        elementId: increment.id,
        expect: { window: { title: "Never shown" }, timeoutMs: 0 },
      },
    ],
  });
  assert.equal(stoppedBatch.isError, true, resultText(stoppedBatch));
  assert.equal(decode(stoppedBatch).status, "stopped");
  const blocked = await h.call(b, "macos_menu", {
    action: "invoke",
    app: String(h.fixture.pid),
    path: ["Workflow", "Increment via menu"],
  });
  assert.equal(blocked.isError, true);
  assert.match(resultText(blocked), /observation_required/);
  assert.equal((await h.readState()).count, 1);
  await h.observe(b);
  const recovered = await h.call(b, "macos_menu", {
    action: "invoke",
    app: String(h.fixture.pid),
    path: ["Workflow", "Increment via menu"],
  });
  assert.notEqual(recovered.isError, true, resultText(recovered));
  assert.equal((await h.readState()).count, 2);
  await receipt("stopped-batch-other-session", {
    stopped: decode(stoppedBatch),
    blocked: resultText(blocked),
    recovered: decode(recovered),
  });
}

export async function crossSessionFreshnessScenarios(
  h: Awaited<ReturnType<typeof harness>>,
  receipt: (phase: string, value: unknown) => Promise<void>,
) {
  const socket = socketPath("workflow-engine.sock");
  const ready = resolve(h.privateDir, "shared-host-ready");
  const stop = resolve(h.privateDir, "shared-host-stop");
  const host = spawn(appBinary(h.root), ["--engine-host"], {
    cwd: h.root,
    env: privateEngineEnvironment(
      h.root,
      {
        ...processEnv(),
        MACOS_COMPUTER_USE_RUST_APP_PREVIEW: "1",
        MACOS_COMPUTER_USE_ENGINE_SOCKET: socket,
        MACOS_COMPUTER_USE_READY_FILE: ready,
        MACOS_COMPUTER_USE_STOP_FILE: stop,
        MACOS_COMPUTER_USE_TRACE_FILE: resolve(
          h.privateDir,
          "shared-host.jsonl",
        ),
        MACOS_COMPUTER_USE_LOG_STDERR: "0",
        MACOS_COMPUTER_USE_RUN_ID: "rust-workflows-e2e",
        MACOS_COMPUTER_USE_SUITE: "rust-workflows",
      },
      "engine-host",
    ),
    stdio: ["pipe", "pipe", "pipe"],
  });
  let stderr = "";
  host.stderr.on("data", (chunk) => {
    stderr += String(chunk);
  });
  const clients: Client[] = [];
  let primary: unknown;
  let failed = false;
  try {
    await eventually(
      async () => existsSync(ready) && existsSync(socket),
      Boolean,
      "shared workflow engine readiness",
    );
    // The public macos_* tools are routed in a probe only under the explicit full profile.
    for (const label of ["shared-a", "shared-b"]) {
      clients.push(
        await h.connect(label, {
          MACOS_COMPUTER_USE_ENGINE_SOCKET: socket,
          MACOS_COMPUTER_USE_TOOL_PROFILE: "full",
        }),
      );
    }
    const [a, b] = clients;
    assert.ok(a && b);
    await scenarios(h, a, b, receipt);
  } catch (error) {
    primary = error;
    failed = true;
  }
  // Sessions disconnect before the stop request, and a stop failure never hides the scenario's.
  await Promise.all(clients.map((client) => client.close().catch(() => {})));
  await writeFile(stop, "stop\n");
  try {
    await eventually(
      async () => host.exitCode !== null || host.signalCode !== null,
      Boolean,
      "shared workflow engine stopped",
    );
    if (!failed) assert.equal(host.exitCode, 0, stderr);
  } finally {
    if (host.exitCode === null && host.signalCode === null) host.kill();
    await writeFile(resolve(h.privateDir, "shared-host-stderr.log"), stderr);
  }
  if (failed) throw primary;
}
