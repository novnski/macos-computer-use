// VM E2E holds real capture/writer boundaries; each held request has a protocol and disk verdict.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, unlink, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { launchInBackground } from "./focus-guard";
import {
  admitted,
  engineWire,
  type RecordingState,
  recording,
} from "./rust-recording-wire";

export async function recordingRaceEvidence(h: {
  root: string;
  directory: string;
  domain: string;
  bundle: string;
  fixtureApp: string;
  args: {
    app: string;
    window_id: number;
    fps: number;
    max_duration_seconds: number;
  };
}) {
  assert.equal(process.env.MACOS_COMPUTER_USE_E2E_VM, "1");
  assert.equal(
    execFileSync("/usr/sbin/sysctl", ["-n", "kern.hv_vmm_present"], {
      encoding: "utf8",
    }).trim(),
    "1",
  );
  const directory = resolve(h.directory, "recording-races");
  const barriers = resolve(directory, "barriers");
  const recordings = resolve(directory, "recordings");
  await mkdir(barriers, { recursive: true, mode: 0o700 });
  await mkdir(recordings, { mode: 0o700 });
  const socket = resolve(directory, "engine.sock");
  const ready = resolve(directory, "ready");
  const stop = resolve(directory, "stop");
  const domain = `${h.domain}.races`;
  const engine = spawn(resolve(h.root, "dist/mcu-app"), ["--engine-host"], {
    cwd: h.root,
    env: {
      ...process.env,
      MACOS_COMPUTER_USE_RUST_APP_PREVIEW: "1",
      MACOS_COMPUTER_USE_ENGINE_SOCKET: socket,
      MACOS_COMPUTER_USE_READY_FILE: ready,
      MACOS_COMPUTER_USE_STOP_FILE: stop,
      MACOS_COMPUTER_USE_MIGRATION_SETTINGS_DOMAIN: domain,
      MACOS_COMPUTER_USE_RECORDING_DIRECTORY: recordings,
      MACOS_COMPUTER_USE_RECORDING_E2E_BARRIERS: barriers,
      MACOS_COMPUTER_USE_TRACE_FILE: resolve(directory, "trace.jsonl"),
      MACOS_COMPUTER_USE_LOG_STDERR: "0",
    },
    stdio: ["pipe", "pipe", "pipe"],
  });
  let stderr = "";
  engine.stderr.on("data", (data) => {
    stderr = `${stderr}${data}`.slice(-8000);
  });
  engine.stdout.resume();
  const wire = engineWire(socket);
  const results: object[] = [];
  const receipts: { name: string; suffix: string; body: string }[] = [];
  let outcome = "failed";
  async function until<T>(
    read: () => Promise<T>,
    accepts: (value: T) => boolean,
    label: string,
  ) {
    const deadline = performance.now() + 15_000;
    while (performance.now() < deadline) {
      const value = await read();
      if (accepts(value)) return value;
      await Bun.sleep(5);
    }
    throw new Error(`${label}: ${stderr}`);
  }
  const start = (
    session: string,
    seconds = 30,
    timeoutMs = 15_000,
    target = h.args,
  ) =>
    wire.call(
      session,
      {
        method: "recording_start",
        target: { kind: "pid", pid: Number(target.app) },
        windowId: target.window_id,
        fps: h.args.fps,
        maxDurationSeconds: seconds,
        maxBytes: 16_777_216,
        audio: false,
        engine: "asset_writer",
        ownerPid: process.pid,
      },
      timeoutMs,
    );
  const status = async (session: string) =>
    recording(
      await wire.call(session, {
        method: "recording_status",
        recording_id: null,
      }).reply,
    );
  const terminal = (session: string) =>
    until(
      () => status(session),
      (value) => ["completed", "failed", "cancelled"].includes(value.state),
      `${session} terminal status`,
    );
  async function arm(...names: string[]) {
    for (const name of await readdir(barriers))
      await unlink(resolve(barriers, name));
    for (const name of names)
      await writeFile(resolve(barriers, `${name}.arm`), "armed");
  }
  const reached = async (name: string, suffix = "reached") => {
    const path = resolve(barriers, `${name}.${suffix}`);
    await until(async () => existsSync(path), Boolean, `${name}.${suffix}`);
    const body = await readFile(path, "utf8");
    receipts.push({ name, suffix, body });
    return body;
  };
  const release = (name: string) =>
    writeFile(resolve(barriers, `${name}.release`), "release");
  function preference(neverCapture: boolean) {
    const json = resolve(directory, "preferences.json");
    const plist = resolve(directory, "preferences.plist");
    // Write through Bun so the test process owns the entire preference update before release.
    return writeFile(
      json,
      JSON.stringify({ ConsentApps: { [h.bundle]: { neverCapture } } }),
    ).then(() => {
      execFileSync("plutil", ["-convert", "xml1", "-o", plist, json]);
      execFileSync("defaults", ["import", domain, plist]);
    });
  }
  async function unpublished(value: RecordingState) {
    assert.equal(value.path, null);
    await until(
      async () =>
        existsSync(
          resolve(recordings, value.recordingId, "recording.partial.mp4"),
        ),
      (value) => !value,
      "partial removed",
    );
    assert.equal(
      existsSync(resolve(recordings, value.recordingId, "recording.mp4")),
      false,
    );
  }
  try {
    await until(
      async () => existsSync(ready) && existsSync(socket),
      Boolean,
      "recording race engine ready",
    );
    for (const mode of ["cancel", "deadline"]) {
      await arm("start-admitted", "flushed");
      const session = `admitted-start-${mode}`;
      const starting = start(session, 30, mode === "deadline" ? 5_000 : 15_000);
      await reached("start-admitted");
      if (mode === "cancel") await wire.cancel(starting.id);
      await reached("start-admitted", "interrupted");
      await release("start-admitted");
      admitted(await starting.reply, "recording_start_pending");
      // Start cancellation can win before finalization or at the flush fence.
      await release("flushed");
      const cancelled = await terminal(session);
      assert.equal(cancelled.state, "cancelled");
      assert.equal(
        cancelled.stopReason,
        mode === "deadline" ? "start_timeout" : "start_cancelled",
      );
      await unpublished(cancelled);
      results.push({ name: `admitted_start_${mode}`, status: cancelled });

      await arm("start-admitted");
      const publishedSession = `published-start-${mode}`;
      const publishedStart = start(
        publishedSession,
        2,
        mode === "deadline" ? 8_000 : 15_000,
      );
      await reached("start-admitted");
      const published = await terminal(publishedSession);
      assert.equal(published.state, "completed");
      if (mode === "cancel") await wire.cancel(publishedStart.id);
      await reached("start-admitted", "interrupted");
      await release("start-admitted");
      assert.deepEqual(recording(await publishedStart.reply), published);
      assert.ok(published.path && existsSync(published.path));
      results.push({ name: `published_start_${mode}`, status: published });
    }

    for (const mode of ["cancel", "deadline"]) {
      await arm("flushed");
      const session = `admitted-stop-${mode}`;
      const current = recording(await start(session).reply);
      const stopping = wire.call(
        session,
        { method: "recording_stop", recording_id: current.recordingId },
        mode === "deadline" ? 500 : 15_000,
      );
      await reached("flushed");
      if (mode === "cancel") await wire.cancel(stopping.id);
      admitted(await stopping.reply, "recording_stop_pending");
      await release("flushed");
      const completed = await terminal(session);
      assert.equal(completed.state, "completed");
      assert.equal(completed.stopReason, "requested");
      results.push({ name: `admitted_stop_${mode}`, status: completed });
    }

    await arm("flushed");
    const ownerSession = "flushed-owner-exit";
    const ownerClient = new Client({
      name: "recording-flush-owner",
      version: "1",
    });
    const ownerTransport = new StdioClientTransport({
      command: resolve(h.root, "dist/mcu-server"),
      env: {
        ...Object.fromEntries(
          Object.entries(process.env).filter(
            (entry): entry is [string, string] => entry[1] !== undefined,
          ),
        ),
        MACOS_COMPUTER_USE_RUST_CONNECTED_SERVER: "1",
        MACOS_COMPUTER_USE_ENGINE_SOCKET: socket,
        MACOS_COMPUTER_USE_ENGINE_SESSION_ID: ownerSession,
        MACOS_COMPUTER_USE_LOG_STDERR: "0",
        MACOS_COMPUTER_USE_TRACE_FILE: resolve(
          directory,
          "flush-owner-trace.jsonl",
        ),
      },
    });
    try {
      await ownerClient.connect(ownerTransport);
      const reply = await ownerClient.callTool(
        {
          name: "mcu_rust_recording_start",
          arguments: { ...h.args, max_duration_seconds: 2 },
        },
        { timeout: 15_000 },
      );
      assert.equal(reply.isError, false, JSON.stringify(reply));
      await reached("flushed");
      assert.ok(ownerTransport.pid);
      const ownerPid = ownerTransport.pid;
      process.kill(ownerPid, "SIGKILL");
      await until(
        async () => {
          try {
            process.kill(ownerPid, 0);
            return false;
          } catch {
            return true;
          }
        },
        Boolean,
        "MCP owner exits while flushed output is held",
      );
      await release("flushed");
      const cancelled = await terminal(ownerSession);
      assert.equal(cancelled.state, "cancelled");
      assert.equal(cancelled.stopReason, "owner_exited");
      await unpublished(cancelled);
      assert.equal(engine.exitCode, null, "app engine survives owner loss");
      results.push({ name: "after_flush_owner_exit", status: cancelled });
    } finally {
      await ownerClient.close().catch(() => {});
    }

    for (const mode of ["stop", "deadline"]) {
      await arm("capture-error");
      const session = `privacy-error-${mode}`;
      const current = recording(
        await start(session, mode === "deadline" ? 3 : 30).reply,
      );
      await preference(true);
      assert.equal(
        JSON.parse(await reached("capture-error")).error,
        "capture_excluded",
      );
      await preference(false);
      const stopping =
        mode === "stop"
          ? wire.call(session, {
              method: "recording_stop",
              recording_id: current.recordingId,
            })
          : undefined;
      await reached("capture-error", "interrupted");
      await release("capture-error");
      if (stopping)
        assert.equal(recording(await stopping.reply).state, "failed");
      const failed = await terminal(session);
      assert.equal(failed.state, "failed");
      assert.equal(failed.errorCode, "capture_excluded");
      await unpublished(failed);
      results.push({ name: `privacy_error_racing_${mode}`, status: failed });
    }

    for (const mode of ["disconnect", "privacy"]) {
      await arm("flushed");
      const session = `flushed-${mode}`;
      recording(await start(session, 2).reply);
      await reached("flushed");
      const disconnected =
        mode === "disconnect"
          ? wire.call(session, { method: "session_disconnected" })
          : undefined;
      if (disconnected)
        assert.equal(
          await reached("flushed", "stopped"),
          "session_disconnected",
        );
      else await preference(true);
      await release("flushed");
      if (disconnected) assert.equal((await disconnected.reply).ok, true);
      const failed = await terminal(session);
      assert.equal(failed.state, disconnected ? "cancelled" : "failed");
      assert.equal(
        disconnected ? failed.stopReason : failed.errorCode,
        disconnected ? "session_disconnected" : "capture_excluded",
      );
      await unpublished(failed);
      await preference(false);
      results.push({ name: `after_flush_${mode}`, status: failed });
    }
    for (const mode of ["stop", "deadline"]) {
      await arm("encoder-error", "encoder-invalid-frame");
      const session = `encoder-error-${mode}`;
      const current = recording(
        await start(session, mode === "deadline" ? 3 : 30).reply,
      );
      assert.equal(
        JSON.parse(await reached("encoder-error")).error,
        "recording_frame_invalid",
      );
      const stopping =
        mode === "stop"
          ? wire.call(session, {
              method: "recording_stop",
              recording_id: current.recordingId,
            })
          : undefined;
      await reached("encoder-error", "interrupted");
      await release("encoder-error");
      if (stopping)
        assert.equal(recording(await stopping.reply).state, "failed");
      const failed = await terminal(session);
      assert.equal(failed.errorCode, "recording_frame_invalid");
      await unpublished(failed);
      results.push({ name: `encoder_error_racing_${mode}`, status: failed });
    }
    await arm("capture-error");
    const fixtureState = resolve(directory, "geometry-fixture.json");
    const geometryArm = resolve(directory, "geometry.arm");
    const fixture = await launchInBackground(
      h.fixtureApp,
      [fixtureState, `--capture-geometry-arm=${geometryArm}`],
      async () =>
        existsSync(fixtureState)
          ? JSON.parse(await readFile(fixtureState, "utf8")).pid
          : undefined,
    );
    try {
      await until(
        async () =>
          JSON.parse(await readFile(fixtureState, "utf8")).compositorReady ===
          true,
        Boolean,
        "geometry fixture compositor",
      );
      const windowId = JSON.parse(await readFile(fixtureState, "utf8"))
        .windowNumber as number;
      const session = "window-binding-error-stop";
      const current = recording(
        await start(session, 30, 15_000, {
          ...h.args,
          app: String(fixture.pid),
          window_id: windowId,
        }).reply,
      );
      await writeFile(geometryArm, "armed");
      const code = JSON.parse(await reached("capture-error")).error as string;
      assert.ok(
        ["capture_privacy_incomplete", "window_not_found"].includes(code),
        code,
      );
      const stopping = wire.call(session, {
        method: "recording_stop",
        recording_id: current.recordingId,
      });
      await reached("capture-error", "interrupted");
      await release("capture-error");
      const failed = recording(await stopping.reply);
      assert.equal(failed.state, "failed");
      assert.equal(failed.errorCode, code);
      await unpublished(failed);
      results.push({
        name: "window_binding_error_racing_stop",
        status: failed,
      });
    } finally {
      fixture.kill();
      await fixture.exited;
    }
    outcome = "passed";
    return results;
  } finally {
    for (const name of [
      "start-admitted",
      "capture-error",
      "encoder-error",
      "flushed",
    ])
      await release(name);
    try {
      execFileSync("defaults", ["delete", domain], { stdio: "ignore" });
    } catch {}
    await writeFile(stop, "stop");
    let cleanup = "failed";
    try {
      await until(
        async () => engine.exitCode ?? engine.signalCode,
        (value) => value !== null,
        "recording race engine exit",
      ).catch(async () => {
        engine.kill("SIGTERM");
        await until(
          async () => engine.exitCode ?? engine.signalCode,
          (value) => value !== null,
          "recording race engine terminated",
        );
      });
      cleanup = "passed";
    } finally {
      await writeFile(
        resolve(directory, "result.json"),
        JSON.stringify(
          {
            outcome: cleanup === "passed" ? outcome : "failed",
            cleanup,
            results,
            receipts,
            replies: wire.replies,
          },
          null,
          2,
        ),
      );
    }
  }
}
