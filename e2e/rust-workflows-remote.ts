import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import {
  eventually,
  processEnv,
  resultText,
} from "./rust-action-settle-helpers.js";
import { appBinary, privateEngineEnvironment } from "./rust-environment.js";
import type { harness } from "./rust-workflows-harness.js";
import {
  expiredWireScenario,
  lostReplyScenario,
  saturateEngineConnections,
} from "./rust-workflows-wire.js";
import { socketPath } from "./socket-dir.js";

// Exercise the same native fixture through an app-owned engine. A 36 s native timeline
// distinguishes the advertised 60 s run budget from the former 35 s transport deadline.
export async function remoteScenarios(h: Awaited<ReturnType<typeof harness>>) {
  const socket = socketPath("workflow-engine.sock");
  const ready = resolve(h.privateDir, "host-ready");
  const stop = resolve(h.privateDir, "host-stop");
  const trace = resolve(h.privateDir, "host.jsonl");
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
        MACOS_COMPUTER_USE_TRACE_FILE: trace,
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
  try {
    await eventually(
      async () => existsSync(ready) && existsSync(socket),
      Boolean,
      "workflow app-owned engine readiness",
    );
    const remote = await h.connect("remote", {
      MACOS_COMPUTER_USE_ENGINE_SOCKET: socket,
    });
    await expiredWireScenario(h, remote, socket);
    await lostReplyScenario(h, socket);
    await h.reset();
    const observation = await h.observe(remote);
    await h.command("workflow_timeline", "workflow_timeline");
    const started = Date.now();
    const result = await h.report(
      remote,
      "mcu_rust_workflow",
      observation,
      [
        {
          kind: "wait",
          condition: {
            kind: "element_exists",
            identifier: "batch.close-panel",
          },
          timeout_ms: 25_000,
        },
        {
          kind: "wait",
          condition: {
            kind: "element_absent",
            identifier: "batch.close-panel",
          },
          timeout_ms: 25_000,
        },
        { kind: "press", identifier: "batch.increment" },
      ],
      { timeout_ms: 45_000 },
    );
    assert.equal(result.status, "completed");
    assert.equal(result.steps.length, 3);
    assert.equal((await h.readState()).count, 1);
    assert.ok(
      Date.now() - started > 35_000,
      "run exceeded the former remote cap",
    );
    h.scenarios.push({
      scenario: "app-owned run beyond 35 seconds",
      trace,
      ...result,
    });

    await h.reset();
    const cancelledObservation = await h.observe(remote);
    const controller = new AbortController();
    const cancellation = h
      .call(
        remote,
        "mcu_rust_batch",
        {
          observation_id: cancelledObservation.observationId,
          steps: [
            { kind: "press", identifier: "batch.increment" },
            {
              kind: "wait",
              condition: {
                kind: "element_exists",
                identifier: "missing.target",
              },
              timeout_ms: 10_000,
            },
            { kind: "press", identifier: "batch.increment" },
          ],
        },
        controller.signal,
      )
      .then(
        () => "unexpected success",
        (error: unknown) => String(error),
      );
    await eventually(
      h.readState,
      (state) => state.count === 1,
      "remote input reached fixture",
    );
    const releaseCancellationConnections =
      await saturateEngineConnections(socket);
    try {
      assert.equal(
        releaseCancellationConnections.receipt.unexpectedClosures,
        0,
      );
      assert.equal(releaseCancellationConnections.receipt.unexpectedReplies, 0);
      controller.abort();
      assert.match(await cancellation, /abort|cancel/i);
      await eventually(
        h.actionLockAvailable,
        Boolean,
        "saturated explicit remote cancellation released the action lock",
        5000,
      );
      assert.equal(
        releaseCancellationConnections.receipt.unexpectedClosures,
        0,
      );
      assert.equal(releaseCancellationConnections.receipt.unexpectedReplies, 0);
    } finally {
      releaseCancellationConnections();
    }
    assert.equal((await h.readState()).count, 1);
    h.scenarios.push({
      scenario:
        "saturated explicit remote cancellation stops input and releases lock",
      saturation: releaseCancellationConnections.receipt,
    });

    await h.reset();
    const disconnectedObservation = await h.observe(remote);
    const disconnected = h
      .call(remote, "mcu_rust_batch", {
        observation_id: disconnectedObservation.observationId,
        steps: [
          { kind: "press", identifier: "batch.increment" },
          {
            kind: "wait",
            condition: {
              kind: "element_exists",
              identifier: "missing.target",
            },
            timeout_ms: 10_000,
          },
          { kind: "press", identifier: "batch.increment" },
        ],
      })
      .then(
        (reply) => ({
          replied: true,
          isError: reply.isError === true,
          text: resultText(reply),
        }),
        (error: unknown) => ({
          replied: false,
          isError: true,
          text: String(error),
        }),
      );
    await eventually(
      h.readState,
      (state) => state.count === 1,
      "remote input reached fixture before disconnect",
    );
    const releaseConnections = await saturateEngineConnections(socket);
    try {
      assert.equal(releaseConnections.receipt.unexpectedClosures, 0);
      assert.equal(releaseConnections.receipt.unexpectedReplies, 0);
      await h.terminateServer(remote);
      await remote.close().catch(() => {});
      const ending = await disconnected;
      assert.match(ending.text, /closed|disconnect|transport|cancel/i);
      if (ending.replied) {
        // After SIGTERM rmcp still drains handler replies for 2 s, so the client can receive the
        // run's own reply instead of a closed connection. Delivery truth then rests on that
        // reply: it must be an error that reports unknown delivery, never a finished run.
        assert.equal(ending.isError, true, ending.text);
        assert.match(ending.text, /^workflow_failed: /);
        assert.match(ending.text, /delivery is unknown/i);
        assert.match(ending.text, /do not replay/i);
      }
      await eventually(
        h.actionLockAvailable,
        Boolean,
        "saturated remote disconnect released the action lock",
        5000,
      );
      assert.equal(releaseConnections.receipt.unexpectedClosures, 0);
      assert.equal(releaseConnections.receipt.unexpectedReplies, 0);
    } finally {
      releaseConnections();
    }
    assert.equal((await h.readState()).count, 1);
    const recovery = await h.connect("remote-recovery", {
      MACOS_COMPUTER_USE_ENGINE_SOCKET: socket,
    });
    let refusedRecoveryReads = 0;
    const recoveredObservation = await eventually(
      async () => {
        try {
          return await h.observe(recovery);
        } catch (error) {
          // Closing the inert peers wakes their frame readers; observe until their admission
          // slots are released. This retries only a passive read, never the cancelled input.
          if (!/correlation|engine_busy/.test(String(error))) throw error;
          refusedRecoveryReads++;
          return undefined;
        }
      },
      (value) => value !== undefined,
      "remote engine slots released after cancellation",
      3000,
    );
    assert.ok(recoveredObservation);
    const recovered = await h.report(
      recovery,
      "mcu_rust_batch",
      recoveredObservation,
      [{ kind: "press", identifier: "batch.increment" }],
    );
    assert.equal(recovered.status, "completed");
    assert.equal((await h.readState()).count, 2);
    const ending = await disconnected;
    h.scenarios.push({
      scenario: "saturated remote disconnect stops input and releases lock",
      disconnect: {
        replied: ending.replied,
        isError: ending.isError,
        code: ending.text.split(":", 1)[0],
      },
      refusedRecoveryReads,
      saturation: releaseConnections.receipt,
    });
    await recovery.close();
  } finally {
    await writeFile(stop, "stop\n");
    try {
      await eventually(
        async () => host.exitCode !== null || host.signalCode !== null,
        Boolean,
        "workflow app-owned engine stopped",
      );
      assert.equal(host.exitCode, 0, stderr);
    } finally {
      if (host.exitCode === null && host.signalCode === null) host.kill();
      await writeFile(resolve(h.privateDir, "host-stderr.log"), stderr);
    }
  }
}
