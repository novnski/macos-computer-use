// VM E2E observes the shipped engine, native fixture, files and process lifetime only.
// Internal races that cannot be selected externally remain explicitly unproven in the artifact.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { launchInBackground } from "./focus-guard";
import { privateEngineEnvironment } from "./rust-environment.js";
import {
  admitted,
  engineWire,
  type RecordingState,
  recording,
} from "./rust-recording-wire";
import { socketPath as privateSocketPath } from "./socket-dir.js";

export async function recordingRaceEvidence(h: {
  root: string;
  directory: string;
  domain: string;
  fixtureApp: string;
  videoProbe: string;
  maskQuery: string;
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
  const recordings = resolve(directory, "recordings");
  await mkdir(recordings, { recursive: true, mode: 0o700 });
  const socket = privateSocketPath("recording.sock");
  const ready = resolve(directory, "ready");
  const stop = resolve(directory, "stop");
  const operator = resolve(directory, "operator.json");
  const engine = spawn(resolve(h.root, "dist/mcu-app"), ["--engine-host"], {
    cwd: h.root,
    env: privateEngineEnvironment(
      h.root,
      {
        ...process.env,
        MACOS_COMPUTER_USE_RUST_APP_PREVIEW: "1",
        MACOS_COMPUTER_USE_ENGINE_SOCKET: socket,
        MACOS_COMPUTER_USE_READY_FILE: ready,
        MACOS_COMPUTER_USE_STOP_FILE: stop,
        MACOS_COMPUTER_USE_OPERATOR_CONTROL_FILE: operator,
        MACOS_COMPUTER_USE_MIGRATION_SETTINGS_DOMAIN: `${h.domain}.external`,
        MACOS_COMPUTER_USE_RECORDING_DIRECTORY: recordings,
        MACOS_COMPUTER_USE_TRACE_FILE: resolve(directory, "trace.jsonl"),
        MACOS_COMPUTER_USE_LOG_STDERR: "0",
      },
      "engine-host",
    ),
    stdio: ["pipe", "pipe", "pipe"],
  });
  let stderr = "";
  engine.stderr.on("data", (data) => {
    stderr = `${stderr}${data}`.slice(-8000);
  });
  engine.stdout.resume();
  const wire = engineWire(socket);
  const results: object[] = [];
  const sessions = new Set<string>();
  const unproven = [
    "admitted_start_cancellation_or_deadline_before_reply",
    "start_cancellation_or_deadline_after_publication_before_reply",
    "admitted_stop_cancellation_or_deadline_after_publication_before_reply",
    "forcing_admitted_stop_interruption_before_publication",
    "privacy_window_or_encoder_error_racing_stop_or_deadline",
    "owner_disconnect_or_privacy_change_during_flush",
    "operator_change_during_native_publication_validation",
  ];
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
  const start = (session: string, target = h.args) => {
    sessions.add(session);
    return wire.call(session, {
      method: "recording_start",
      target: { kind: "pid", pid: Number(target.app) },
      windowId: target.window_id,
      fps: h.args.fps,
      maxDurationSeconds: 30,
      maxBytes: 16_777_216,
      audio: false,
      engine: "asset_writer",
      ownerPid: process.pid,
    });
  };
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
      `${session} terminal`,
    );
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
  async function finalFile(value: RecordingState) {
    assert.equal(value.state, "completed");
    assert.ok(value.path);
    const file = await stat(value.path);
    assert.equal(file.size, value.bytes);
    assert.ok(file.size > 0);
    assert.equal(file.mode & 0o777, 0o600);
    const parent = await stat(resolve(value.path, ".."));
    assert.equal(parent.mode & 0o777, 0o700);
    await until(
      async () =>
        existsSync(
          resolve(recordings, value.recordingId, "recording.partial.mp4"),
        ),
      (value) => !value,
      "completed partial removed",
    );
    const decoded = resolve(directory, "decoded", value.recordingId);
    const video = JSON.parse(
      execFileSync(h.videoProbe, [value.path, h.maskQuery, decoded], {
        encoding: "utf8",
        timeout: 20_000,
      }),
    ) as {
      playable: boolean;
      readerCompleted: boolean;
      audioTracks: number;
      videoTracks: number;
      error?: string;
      durationSeconds: number;
      frames: {
        time: number;
        maskMin: number[];
        maskMax: number[];
        greenPixels: number;
      }[];
    };
    assert.equal(video.error, undefined);
    assert.equal(video.playable, true);
    assert.equal(video.readerCompleted, true);
    assert.equal(video.audioTracks, 0);
    assert.equal(video.videoTracks, 1);
    assert.equal(video.frames.length, value.frames);
    assert.ok(Math.abs(video.durationSeconds - value.durationSeconds) < 0.1);
    for (const frame of video.frames) {
      assert.ok(frame.greenPixels > 20_000);
      assert.ok(frame.maskMin.every((channel) => channel >= 108));
      assert.ok(frame.maskMax.every((channel) => channel <= 132));
    }
    return {
      stat: {
        bytes: file.size,
        mode: file.mode & 0o777,
        directoryMode: parent.mode & 0o777,
      },
      partialAbsent: true,
      decoded,
      video,
    };
  }
  const operatorStatus = async (session: string) => {
    const reply = await wire.call(session, {
      method: "operator_status",
      session_id: session,
      target_key: null,
    }).reply;
    assert.equal(reply.ok, true, JSON.stringify(reply));
    return reply.data?.data as unknown as { paused: boolean };
  };
  try {
    await until(
      async () => existsSync(ready) && existsSync(socket),
      Boolean,
      "external recording engine ready",
    );
    for (const mode of ["cancel", "deadline"]) {
      const session = `observed-stop-${mode}`;
      const current = recording(await start(session).reply);
      assert.equal(current.state, "recording");
      const stopping = wire.call(
        session,
        { method: "recording_stop", recording_id: current.recordingId },
        mode === "deadline" ? 1000 : 15_000,
      );
      let replyArrived = false;
      void stopping.reply.then(
        () => {
          replyArrived = true;
        },
        () => {},
      );
      const observed = await until(
        () => status(session),
        (value) => value.stopReason === "requested",
        "stop admission visible through status",
      );
      const replyPendingAtObservation = !replyArrived;
      const cancellationSent = mode === "cancel" && replyPendingAtObservation;
      if (cancellationSent) await wire.cancel(stopping.id);
      const reply = await stopping.reply;
      if (!reply.ok) admitted(reply, "recording_stop_pending");
      else assert.equal(recording(reply).state, "completed");
      const completed = await terminal(session);
      const fileEvidence = await finalFile(completed);
      assert.deepEqual(
        recording(
          await wire.call(session, {
            method: "recording_stop",
            recording_id: current.recordingId,
          }).reply,
        ),
        completed,
      );
      results.push({
        name: `externally_observed_stop_${mode}`,
        observed,
        replyPendingAtObservation,
        cancellationSent,
        pendingInterruptionObserved: !reply.ok,
        terminal: completed,
        fileEvidence,
        postCommitRace: "unproven",
      });
    }
    const pausedSession = "externally-paused-recording";
    assert.equal(
      recording(await start(pausedSession).reply).state,
      "recording",
    );
    await writeFile(operator, JSON.stringify({ action: "pause" }));
    await until(
      () => operatorStatus(pausedSession),
      (value) => value.paused,
      "operator pause acknowledged",
    );
    const paused = await terminal(pausedSession);
    assert.equal(paused.state, "failed");
    assert.equal(paused.errorCode, "operator_paused");
    await unpublished(paused);
    results.push({
      name: "operator_pause_during_active_recording",
      status: paused,
      exactPublicationRace: "unproven",
    });
    await writeFile(operator, JSON.stringify({ action: "resume" }));
    await until(
      () => operatorStatus(pausedSession),
      (value) => !value.paused,
      "operator resume acknowledged",
    );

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
      const session = "externally-observed-window-failure";
      assert.equal(
        recording(
          await start(session, {
            ...h.args,
            app: String(fixture.pid),
            window_id: windowId,
          }).reply,
        ).state,
        "recording",
      );
      await writeFile(geometryArm, "armed");
      await until(
        async () => existsSync(`${geometryArm}.resized`),
        Boolean,
        "native compositor resize receipt",
      );
      const receipt = await readFile(`${geometryArm}.resized`, "utf8");
      assert.equal(receipt, "resized");
      const failed = await terminal(session);
      assert.equal(failed.state, "failed");
      assert.ok(
        [
          "capture_privacy_incomplete",
          "window_not_found",
          "recording_geometry_changed",
        ].includes(failed.errorCode ?? ""),
      );
      await unpublished(failed);
      results.push({
        name: "native_window_binding_failure",
        receipt,
        status: failed,
        concurrentStopOrDeadline: "unproven",
      });
    } finally {
      fixture.kill();
      await fixture.exited;
    }
    outcome = "passed";
    return results;
  } finally {
    let cleanup = "failed";
    try {
      for (const session of sessions)
        assert.equal(
          (await wire.call(session, { method: "session_disconnected" }).reply)
            .ok,
          true,
        );
      await writeFile(stop, "stop");
      await until(
        async () => engine.exitCode ?? engine.signalCode,
        (value) => value !== null,
        "external recording engine exit",
      ).catch(async () => {
        engine.kill("SIGTERM");
        await until(
          async () => engine.exitCode ?? engine.signalCode,
          (value) => value !== null,
          "external recording engine terminated",
        );
      });
      cleanup = "passed";
    } finally {
      if (engine.exitCode === null && engine.signalCode === null)
        engine.kill("SIGTERM");
      await writeFile(
        resolve(directory, "result.json"),
        JSON.stringify(
          {
            outcome: cleanup === "passed" ? outcome : "failed",
            cleanup,
            results,
            unproven,
            replies: wire.replies,
          },
          null,
          2,
        ),
      );
    }
  }
}
