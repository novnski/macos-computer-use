// VM E2E observes the shipped engine, native fixture, files and process lifetime.
// One guarded private EngineHost checkpoint orders cancellation; it changes no input/result.
// Internal races that cannot be selected externally remain explicitly unproven in the artifact.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { launchInBackground } from "./focus-guard";
import { recordingMediaEvidence } from "./recording-media-evidence.js";
import { appBinary, privateEngineEnvironment } from "./rust-environment.js";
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
  const workerBarrier = resolve(dirname(socket), "recording-cancel-barrier");
  const ready = resolve(directory, "ready");
  const stop = resolve(directory, "stop");
  const operator = resolve(directory, "operator.json");
  const engine = spawn(appBinary(h.root), ["--engine-host"], {
    cwd: h.root,
    env: privateEngineEnvironment(
      h.root,
      {
        ...process.env,
        MACOS_COMPUTER_USE_RUST_APP_PREVIEW: "1",
        MACOS_COMPUTER_USE_ENGINE_SOCKET: socket,
        MACOS_COMPUTER_USE_RECORDING_TEST_BARRIER: workerBarrier,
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
  async function recordingTasks(
    session: string,
    expected: number,
    label: string,
  ) {
    sessions.add("recording-task-inspector");
    const rows = await until(
      async () => {
        const reply = await wire.call("recording-task-inspector", {
          method: "feedback",
        }).reply;
        assert.equal(reply.ok, true, JSON.stringify(reply));
        const feedback = reply.data?.data as unknown as {
          activeSessions: number;
          targets: { session: string; operation: string }[];
        };
        assert.ok(Array.isArray(feedback.targets));
        assert.ok(feedback.targets.length <= 260);
        assert.equal(
          feedback.activeSessions,
          new Set(feedback.targets.map((task) => task.session)).size,
        );
        return feedback.targets.filter(
          (task) => task.session === session && task.operation === "recording",
        );
      },
      (value) => value.length === expected,
      label,
    );
    results.push({ name: label, session, operatorTasks: rows });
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
  const finalFile = (value: RecordingState) =>
    recordingMediaEvidence(value, {
      recordings,
      directory,
      videoProbe: h.videoProbe,
      maskQuery: h.maskQuery,
      until,
    });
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
      await recordingTasks(
        session,
        1,
        `${mode}: recording is visible to the operator`,
      );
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
      await recordingTasks(
        session,
        0,
        `${mode}: completed recording has no operator task`,
      );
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
    for (const action of ["stop_target", "stop_all"] as const) {
      const session = `explicit-${action}-recording`;
      const active = recording(await start(session).reply);
      assert.equal(active.state, "recording");
      const taskReply = await wire.call("recording-task-inspector", {
        method: "feedback",
      }).reply;
      assert.equal(taskReply.ok, true);
      assert.ok(taskReply.data?.data);
      const tasks = (
        taskReply.data.data as unknown as {
          targets: {
            session: string;
            operation: string;
            targetKey: string | null;
            appName: string;
          }[];
        }
      ).targets;
      const task = tasks.find(
        (row) => row.session === session && row.operation === "recording",
      );
      assert.ok(task?.targetKey, "recording exposes the actual target key");
      await Bun.sleep(600);
      await writeFile(
        operator,
        JSON.stringify(
          action === "stop_all"
            ? { action }
            : { action, key: task.targetKey, name: task.appName },
        ),
      );
      await until(
        async () => existsSync(operator),
        (present) => !present,
        "explicit Stop acknowledged",
      );
      const stopped = await terminal(session);
      assert.equal(stopped.state, "completed");
      assert.equal(
        stopped.stopReason,
        action === "stop_all" ? "operator_stop" : "app_stopped_by_user",
      );
      await recordingTasks(
        session,
        0,
        `${action}: stopped recording task stays absent`,
      );
      const fileEvidence = await finalFile(stopped);
      results.push({
        name: `${action}_finalizes_validated_frames`,
        stopped,
        fileEvidence,
      });
      if (action === "stop_all") {
        await writeFile(operator, JSON.stringify({ action: "resume" }));
        await until(
          () => operatorStatus(session),
          (value) => !value.paused,
          "resume after StopAll",
        );
      }
    }
    // Hold the private recording worker after an encoded native frame, before its next
    // cancellation check. Real fixture capture and operator controls remain unchanged.
    const barrierReceipt = async (suffix: string) => {
      try {
        return JSON.parse(
          await readFile(`${workerBarrier}.${suffix}`, "utf8"),
        ) as Record<string, unknown>;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT")
          return undefined;
        throw error;
      }
    };
    const barrierInput = async (suffix: string, text: string) => {
      const temporary = `${workerBarrier}.${suffix}.temporary`;
      await writeFile(temporary, text, { mode: 0o600, flag: "wx" });
      await rename(temporary, `${workerBarrier}.${suffix}`);
    };
    const session = "pause-resume-stop-before-cancel-observation";
    const current = recording(await start(session).reply);
    assert.equal(current.state, "recording");
    const barrierEvidence: Record<string, unknown> = {
      name: "earlier_pause_cancellation_survives_resume_and_stop",
      path: workerBarrier,
      recording: current,
      operatorBoundaries: [],
    };
    results.push(barrierEvidence);
    try {
      await barrierInput(
        "arm",
        JSON.stringify({ session, recordingId: current.recordingId }),
      );
      const entered = await until(
        () => barrierReceipt("entered"),
        (value) =>
          value?.recordingId === current.recordingId &&
          Number(value.frames) > 0,
        "recording worker entered its private processing barrier",
      );
      barrierEvidence.entered = entered;
      const operatorBoundaries: { action: string; status: RecordingState }[] =
        [];
      barrierEvidence.operatorBoundaries = operatorBoundaries;
      for (const action of ["pause", "resume", "stop_all"] as const) {
        await writeFile(operator, JSON.stringify({ action }));
        await until(
          async () => existsSync(operator),
          (present) => !present,
          `${action} acknowledged while recording worker is held`,
        );
        assert.equal(
          await barrierReceipt("left"),
          undefined,
          "recording worker remains at its processing barrier",
        );
        const boundary = await status(session);
        assert.equal(
          boundary.state,
          "recording",
          "cancellation is not processed before the operator sequence finishes",
        );
        operatorBoundaries.push({ action, status: boundary });
      }
      await barrierInput("release", "release");
      const left = await until(
        () => barrierReceipt("left"),
        (value) => value?.outcome === "released",
        "recording worker processing barrier released",
      );
      const cancelled = await terminal(session);
      barrierEvidence.left = left;
      barrierEvidence.status = cancelled;
      assert.equal(cancelled.state, "failed");
      assert.equal(cancelled.errorCode, "operator_paused");
      assert.equal(cancelled.stopReason, "operator_paused");
      await unpublished(cancelled);
      Object.assign(barrierEvidence, {
        left,
        operatorSequence: ["pause", "resume", "stop_all"],
        status: cancelled,
        finalFileAbsent: true,
      });
    } finally {
      if (!existsSync(`${workerBarrier}.release`))
        await barrierInput("release", "release");
      barrierEvidence.cleanupLeft = await barrierReceipt("left");
      if (barrierEvidence.entered && !barrierEvidence.cleanupLeft) {
        barrierEvidence.cleanupLeft = await until(
          () => barrierReceipt("left"),
          (value) => value !== undefined,
          "private recording barrier exits during cleanup",
        );
      }
      await writeFile(operator, JSON.stringify({ action: "resume" }));
      await until(
        async () => existsSync(operator),
        (present) => !present,
        "resume after prior-Pause race",
      );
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
    await recordingTasks(
      pausedSession,
      0,
      "paused recording has no operator task",
    );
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
    await recordingTasks(
      pausedSession,
      0,
      "resume does not restore a stopped recording task",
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
      await recordingTasks(session, 0, "failed capture has no operator task");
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
