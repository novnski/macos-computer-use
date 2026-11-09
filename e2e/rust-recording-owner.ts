// Real app-owned engine lifecycle. Killing only the MCP owner must stop its surviving engine's
// capture; status survives for the same logical session and media is never published on owner loss.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { stat, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import {
  appBinary,
  migrationProbeEnvironment,
  privateEngineEnvironment,
} from "./rust-environment.js";
import { engineWire } from "./rust-recording-wire.js";

export async function recordingOwnerEvidence(h: {
  root: string;
  directory: string;
  recordings: string;
  domain: string;
  args: Record<string, unknown>;
  videoProbe: string;
  maskQuery: string;
}) {
  const socket = resolve(h.directory, "owner-engine.sock");
  const ready = resolve(h.directory, "owner-ready");
  const stop = resolve(h.directory, "owner-stop");
  const environment = {
    ...Object.fromEntries(
      Object.entries(process.env).filter(
        (entry): entry is [string, string] => entry[1] !== undefined,
      ),
    ),
    MACOS_COMPUTER_USE_MIGRATION_SETTINGS_DOMAIN: h.domain,
    MACOS_COMPUTER_USE_RECORDING_DIRECTORY: h.recordings,
    MACOS_COMPUTER_USE_ENGINE_SOCKET: socket,
    MACOS_COMPUTER_USE_LOG_STDERR: "0",
  };
  const engine = spawn(appBinary(h.root), ["--engine-host"], {
    cwd: h.root,
    env: privateEngineEnvironment(
      h.root,
      {
        ...environment,
        MACOS_COMPUTER_USE_RUST_APP_PREVIEW: "1",
        MACOS_COMPUTER_USE_READY_FILE: ready,
        MACOS_COMPUTER_USE_STOP_FILE: stop,
        MACOS_COMPUTER_USE_TRACE_FILE: resolve(
          h.directory,
          "owner-engine-trace.jsonl",
        ),
      },
      "engine-host",
    ),
    stdio: ["pipe", "pipe", "pipe"],
  });
  let stderr = "";
  engine.stderr.on("data", (value) => {
    stderr = `${stderr}${String(value)}`.slice(-8_000);
  });
  const sessions: Client[] = [];
  const wire = engineWire(socket);
  const operatorTasks: { label: string; session: string; rows: unknown[] }[] =
    [];
  async function verifyTasks(session: string, expected: number, label: string) {
    const rows = await until(
      async () => {
        const reply = await wire.call("recording-task-inspector", {
          method: "feedback",
        }).reply;
        assert.equal(reply.ok, true, JSON.stringify(reply));
        const feedback = reply.data?.data as unknown as {
          targets: { session: string; operation: string }[];
        };
        assert.ok(Array.isArray(feedback.targets));
        assert.ok(feedback.targets.length <= 260);
        return feedback.targets.filter(
          (task) => task.session === session && task.operation === "recording",
        );
      },
      (value) => value.length === expected,
      label,
    );
    operatorTasks.push({ label, session, rows });
  }

  async function until<T>(
    read: () => Promise<T>,
    accepts: (value: T) => boolean,
    label: string,
  ) {
    const deadline = performance.now() + 20_000;
    while (performance.now() < deadline) {
      const value = await read();
      if (accepts(value)) return value;
      await Bun.sleep(10);
    }
    throw new Error(`${label}: ${stderr}`);
  }
  // `afterOwnerCrash`: the surviving engine handles the crashed owner's kqueue NOTE_EXIT
  // asynchronously. Until then the same session ID is refused as session_owner_mismatch before
  // anything is sent, so registering again (bounded) is not a replay.
  async function connect(id: string, afterOwnerCrash = false) {
    const deadline = performance.now() + 10_000;
    for (;;) {
      const client = new Client({
        name: "rust-recording-owner-e2e",
        version: "1",
      });
      const transport = new StdioClientTransport({
        command: resolve(h.root, "dist/mcu-server"),
        env: migrationProbeEnvironment({
          ...environment,
          MACOS_COMPUTER_USE_RUST_CONNECTED_SERVER: "1",
          MACOS_COMPUTER_USE_ENGINE_SESSION_ID: id,
          MACOS_COMPUTER_USE_TRACE_FILE: resolve(
            h.directory,
            `${id}-trace.jsonl`,
          ),
        }),
        stderr: afterOwnerCrash ? "pipe" : "inherit",
      });
      let serverStderr = "";
      transport.stderr?.on("data", (chunk) => {
        serverStderr += String(chunk);
      });
      try {
        await client.connect(transport);
        sessions.push(client);
        return { client, transport };
      } catch (error) {
        await Bun.sleep(50);
        if (
          !afterOwnerCrash ||
          !serverStderr.includes("session_owner_mismatch") ||
          performance.now() >= deadline
        )
          throw new Error(`${String(error)}: ${serverStderr}`);
        await Bun.sleep(100);
      }
    }
  }
  async function call(
    client: Client,
    method: string,
    args: Record<string, unknown>,
  ) {
    const result = await client.callTool(
      { name: `mcu_rust_recording_${method}`, arguments: args },
      { timeout: 25_000 },
    );
    assert.equal(result.isError, false, JSON.stringify(result));
    return (
      result.structuredContent as {
        data: {
          recordingId: string;
          state: string;
          stopReason: string | null;
          path: string | null;
          finalPath?: string;
        };
      }
    ).data;
  }
  try {
    await until(
      async () => existsSync(ready) && existsSync(socket),
      Boolean,
      "app-owned engine ready",
    );
    const owner = await connect("video-crash-owner");
    const start = await call(owner.client, "start", {
      ...h.args,
      max_duration_seconds: 30,
    });
    assert.equal(start.state, "recording");
    await verifyTasks(
      "video-crash-owner",
      1,
      "recording owner task is visible",
    );
    assert.ok(owner.transport.pid);
    const foreign = await connect("video-foreign-owner");
    for (const operation of ["status", "stop"]) {
      const refused = await foreign.client.callTool({
        name: `mcu_rust_recording_${operation}`,
        arguments: { recording_id: start.recordingId },
      });
      assert.equal(refused.isError, true);
      assert.match(JSON.stringify(refused), /recording_not_found/);
    }
    process.kill(owner.transport.pid, "SIGKILL");
    const inspector = await connect("video-crash-owner", true);
    const crashed = await until(
      () =>
        call(inspector.client, "status", { recording_id: start.recordingId }),
      (status) => status.state === "cancelled" || status.state === "failed",
      "surviving engine reacts to NOTE_EXIT",
    );
    assert.equal(crashed.state, "cancelled", JSON.stringify(crashed));
    assert.equal(crashed.stopReason, "owner_exited");
    assert.equal(crashed.path, null);
    await verifyTasks(
      "video-crash-owner",
      0,
      "owner exit removes recording task",
    );
    await until(
      async () =>
        existsSync(
          resolve(h.recordings, start.recordingId, "recording.partial.mp4"),
        ),
      (exists) => !exists,
      "owner exit unlinks partial media",
    );
    assert.equal(
      existsSync(resolve(h.recordings, start.recordingId, "recording.mp4")),
      false,
    );
    assert.equal(engine.exitCode, null, "engine survives MCP owner crash");
    const clean = await connect("video-clean-owner");
    const cleanStart = await call(clean.client, "start", {
      ...h.args,
      max_duration_seconds: 30,
    });
    assert.equal(cleanStart.state, "recording");
    await verifyTasks("video-clean-owner", 1, "clean owner task is visible");
    await clean.client.close();
    const cleanInspector = await connect("video-clean-owner");
    const disconnected = await until(
      () => call(cleanInspector.client, "status", {}),
      (status) => status.state === "cancelled" || status.state === "failed",
      "clean disconnect cancels recording",
    );
    assert.equal(disconnected.state, "cancelled");
    assert.equal(disconnected.stopReason, "session_disconnected");
    assert.equal(disconnected.path, null);
    const engineSurvived = engine.exitCode === null;
    // Graceful SIGTERM (rust-recording.md item 7). Failure modes: the host dies before the file
    // is finalized (no final file, or a partial left behind); the orderly shutdown hangs; the
    // file is unplayable or unmasked; the default signal action ends the host instead.
    await verifyTasks(
      "video-clean-owner",
      0,
      "clean disconnect removes recording task",
    );
    await Bun.sleep(500);
    await verifyTasks(
      "video-clean-owner",
      0,
      "disconnect callbacks do not restore recording task",
    );
    const graceful = await connect("video-graceful-owner");
    const gracefulStart = await call(graceful.client, "start", {
      ...h.args,
      max_duration_seconds: 30,
    });
    assert.equal(gracefulStart.state, "recording");
    const finalPath = gracefulStart.finalPath ?? "";
    assert.ok(
      finalPath.startsWith(resolve(h.recordings, gracefulStart.recordingId)),
      JSON.stringify(gracefulStart),
    );
    assert.equal(existsSync(finalPath), false, "not linked before finalizing");
    await Bun.sleep(1_500);
    const signalled = performance.now();
    engine.kill("SIGTERM");
    await until(
      async () => engine.exitCode !== null || engine.signalCode !== null,
      Boolean,
      "engine host exits after SIGTERM",
    );
    const exitMs = performance.now() - signalled;
    assert.equal(engine.signalCode, null, "SIGTERM took the orderly path");
    assert.equal(engine.exitCode, 0, stderr);
    assert.ok(exitMs < 7_000, `orderly shutdown took ${exitMs} ms`);
    assert.equal(
      existsSync(finalPath),
      true,
      "SIGTERM finalized the recording",
    );
    assert.equal(
      existsSync(finalPath.replace(/\.mp4$/, ".partial.mp4")),
      false,
      "no partial file after a graceful SIGTERM",
    );
    const file = await stat(finalPath);
    assert.ok(file.size > 0);
    assert.equal(file.mode & 0o777, 0o600);
    const video = JSON.parse(
      execFileSync(
        h.videoProbe,
        [finalPath, h.maskQuery, resolve(h.directory, "sigterm-decoded")],
        { encoding: "utf8", timeout: 30_000 },
      ),
    ) as {
      playable: boolean;
      readerCompleted: boolean;
      error?: string;
      frames: { maskMin: number[]; maskMax: number[]; greenPixels: number }[];
    };
    assert.equal(video.error, undefined);
    assert.equal(video.playable, true);
    assert.equal(video.readerCompleted, true);
    assert.ok(video.frames.length >= 2, `${video.frames.length} frames`);
    for (const frame of video.frames) {
      assert.ok(frame.greenPixels > 20_000);
      assert.ok(frame.maskMin.every((value) => value >= 108));
      assert.ok(frame.maskMax.every((value) => value <= 132));
    }
    const sigterm = {
      recordingId: gracefulStart.recordingId,
      exitMs,
      exitCode: engine.exitCode,
      bytes: file.size,
      framesDecoded: video.frames.length,
    };
    await writeFile(
      resolve(h.directory, "owner-evidence.json"),
      JSON.stringify(
        { crashed, disconnected, engineSurvived, sigterm, operatorTasks },
        null,
        2,
      ),
    );
    return { crashed, disconnected, sigterm, operatorTasks };
  } finally {
    for (const client of sessions) await client.close().catch(() => {});
    await writeFile(stop, "stop");
    if (engine.exitCode === null) {
      await until(
        async () => engine.exitCode,
        (code) => code !== null,
        "engine clean shutdown",
      ).catch(() => {
        engine.kill("SIGTERM");
      });
    }
  }
}
