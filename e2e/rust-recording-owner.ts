// Real app-owned engine lifecycle. Killing only the MCP owner must stop its surviving engine's
// capture; status survives for the same logical session and media is never published on owner loss.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import {
  migrationProbeEnvironment,
  privateEngineEnvironment,
} from "./rust-environment.js";

export async function recordingOwnerEvidence(h: {
  root: string;
  directory: string;
  recordings: string;
  domain: string;
  args: Record<string, unknown>;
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
  const engine = spawn(resolve(h.root, "dist/mcu-app"), ["--engine-host"], {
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
  async function connect(id: string) {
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
    });
    await client.connect(transport);
    sessions.push(client);
    return { client, transport };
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
    const inspector = await connect("video-crash-owner");
    const crashed = await until(
      () =>
        call(inspector.client, "status", { recording_id: start.recordingId }),
      (status) => status.state === "cancelled" || status.state === "failed",
      "surviving engine reacts to NOTE_EXIT",
    );
    assert.equal(crashed.state, "cancelled", JSON.stringify(crashed));
    assert.equal(crashed.stopReason, "owner_exited");
    assert.equal(crashed.path, null);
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
    await writeFile(
      resolve(h.directory, "owner-evidence.json"),
      JSON.stringify(
        { crashed, disconnected, engineSurvived: engine.exitCode === null },
        null,
        2,
      ),
    );
    return { crashed, disconnected };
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
