// VM-only: freshness gates between sessions, proven on one engine. Each embedded migration probe
// owns a private engine, so two of them share no look registry and neither assertion below could
// mean anything there. An app-owned host is the production shape: one engine, many sessions.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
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

// Failure inventory: b reaches another engine, b sees or ends a's recording, b's input lands in it,
// a concurrent recording replaces it. The engine refusing a's session id to another process proves
// that a and b registered on this one engine, so b's false below comes from the session key.
async function recordingIsolationScenario(
  h: Awaited<ReturnType<typeof harness>>,
  a: Client,
  b: Client,
  connectTwin: () => Promise<Client>,
  receipt: (phase: string, value: unknown) => Promise<void>,
) {
  const workflow = async (
    client: Client,
    action: string,
    args: Record<string, unknown> = {},
  ) => h.call(client, "macos_workflow", { action, ...args });
  const success = async (
    client: Client,
    action: string,
    args: Record<string, unknown> = {},
  ) => {
    const response = await workflow(client, action, args);
    assert.notEqual(response.isError, true, resultText(response));
    return decode(response);
  };
  const press = async (client: Client) => {
    const look = await h.observe(client);
    const button = look.elements.find(
      (item) => item.identifier === "batch.increment",
    );
    assert.ok(button);
    const response = await h.call(client, "mcu_rust_press", {
      observation_id: look.observationId,
      element_id: button.id,
    });
    assert.notEqual(response.isError, true, resultText(response));
    await h.observe(client);
  };
  await h.reset();
  await success(a, "record", { name: "isolation-a" });
  const own = await success(a, "status");
  assert.equal(own.recording, true);
  assert.equal(own.name, "isolation-a");
  await assert.rejects(connectTwin);
  assert.match(h.serverStderr(), /session_owner_mismatch/);
  const other = await success(b, "status");
  assert.equal(other.recording, false, "another session sees no recording");
  const stopped = await workflow(b, "stop");
  assert.equal(stopped.isError, true);
  assert.match(resultText(stopped), /workflow_not_recording/);
  assert.equal((await success(b, "cancel")).cancelled, false);
  assert.equal((await success(a, "status")).recording, true);

  await press(b);
  assert.equal((await h.readState()).count, 1);
  assert.equal(
    (await success(a, "status")).steps,
    0,
    "another session's input is not recorded",
  );
  await press(a);
  assert.equal((await h.readState()).count, 2);
  assert.equal((await success(a, "status")).steps, 1);

  await success(b, "record", { name: "isolation-b" });
  assert.equal((await success(a, "status")).name, "isolation-a");
  assert.equal((await success(b, "status")).name, "isolation-b");
  await press(b);
  assert.equal((await success(a, "status")).steps, 1);
  const stoppedB = await success(b, "stop");
  assert.equal(stoppedB.steps, 1);
  assert.equal((await success(a, "status")).name, "isolation-a");
  const stoppedA = await success(a, "stop");
  assert.equal(stoppedA.steps, 1);
  await receipt("recording-isolation-shared-engine", {
    own,
    other,
    refusedStop: resultText(stopped),
    stoppedA,
    stoppedB,
  });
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
  const workflowDir = resolve(h.privateDir, "shared-saved");
  await mkdir(workflowDir, { mode: 0o700 });
  const host = spawn(appBinary(h.root), ["--engine-host"], {
    cwd: h.root,
    env: privateEngineEnvironment(
      h.root,
      {
        ...processEnv(),
        MACOS_COMPUTER_USE_RUST_APP_PREVIEW: "1",
        MACOS_COMPUTER_USE_ENGINE_SOCKET: socket,
        // The engine owns workflow storage; without this it would write to the real home.
        MACOS_COMPUTER_USE_WORKFLOW_DIR: workflowDir,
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
    const connect = (label: string, session: string) =>
      h.connect(label, {
        MACOS_COMPUTER_USE_ENGINE_SOCKET: socket,
        MACOS_COMPUTER_USE_ENGINE_SESSION_ID: session,
        MACOS_COMPUTER_USE_TOOL_PROFILE: "full",
      });
    const a = await connect("shared-a", "workflow-shared-a");
    const b = await connect("shared-b", "workflow-shared-b");
    clients.push(a, b);
    await scenarios(h, a, b, receipt);
    await recordingIsolationScenario(
      h,
      a,
      b,
      () => connect("shared-a-twin", "workflow-shared-a"),
      receipt,
    );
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
