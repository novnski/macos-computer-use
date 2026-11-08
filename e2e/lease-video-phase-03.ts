import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { readdir } from "node:fs/promises";
import { resolve } from "node:path";
import { foregroundTests } from "./focus-guard.js";
export async function phase3(suiteContext: {
  sections: typeof import("./lease-video.js").sections;
  steps: typeof import("./lease-video.js").steps;
  screenRecording: typeof import("./lease-video.js").screenRecording;
  blocked: typeof import("./lease-video.js").blocked;
  call: typeof import("./lease-video.js").call;
  probe: typeof import("./lease-video.js").probe;
  check: typeof import("./lease-video.js").check;
  pids: typeof import("./lease-video.js").pids;
  targetWindow: typeof import("./lease-video.js").targetWindow;
  recordings: typeof import("./lease-video.js").recordings;
  until: typeof import("./lease-video.js").until;
  dir: typeof import("./lease-video.js").dir;
  skipped: typeof import("./lease-video.js").skipped;
  menuHelper: typeof import("./lease-video.js").menuHelper;
  permissions: typeof import("./lease-video.js").permissions;
  workerCommand: typeof import("./lease-video.js").workerCommand;
  isolatedDaemon: typeof import("./lease-video.js").isolatedDaemon;
  socket: typeof import("./lease-video.js").socket;
}) {
  const {
    sections,
    steps,
    blocked,
    call,
    probe,
    check,
    pids,
    recordings,
    until,
    dir,
    skipped,
    menuHelper,
    permissions,
    isolatedDaemon,
  } = suiteContext;

  // G. Session video.
  if (!sections.has("video")) {
    steps.push({ skipped: "video" });
  } else if (!suiteContext.screenRecording) {
    blocked(
      "session video",
      "Screen Recording permission is not granted to the worker",
    );
  } else {
    const record = (args: Record<string, unknown>) =>
      call("macos_record", args);
    type Recording = {
      recordingId: string;
      state: string;
      path: string;
      finalPath: string;
      stopReason?: string;
      engine: string;
      bytes: number;
      error?: unknown;
    };
    const verifyFile = (
      label: string,
      recording: Recording | undefined,
      seconds: [number, number],
    ) => {
      // Rust recording states: starting, recording, finishing, completed, cancelled, failed.
      const finished = recording?.state === "completed";
      const file = recording?.path ?? "";
      const media = finished && existsSync(file) ? probe(file) : undefined;
      check(
        `${label}: finished as .mp4 without a partial file`,
        finished &&
          file.endsWith(".mp4") &&
          !file.endsWith(".partial.mp4") &&
          !existsSync(file.replace(/\.mp4$/, ".partial.mp4")),
        recording,
      );
      check(
        `${label}: playable mp4 with the expected duration`,
        Boolean(
          media?.playable &&
            media.readerStatus === "completed" &&
            media.durationSeconds >= seconds[0] &&
            media.durationSeconds <= seconds[1],
        ),
        media,
      );
      return media;
    };
    // SCRecordingOutput exists from macOS 15; before that the worker refuses it by design.
    const osMajor = Number(
      execFileSync("sw_vers", ["-productVersion"], { encoding: "utf8" }).split(
        ".",
      )[0],
    );
    if (osMajor < 15) {
      const refused = await record({
        action: "start",
        app: String(pids.target),
        windowId: suiteContext.targetWindow,
        engine: "recording_output",
        directory: recordings,
      });
      check(
        "recording_output is refused before macOS 15",
        refused.error?.code === "recording_engine_unavailable",
        refused.error,
      );
    } else {
      // SCRecordingOutput cannot fill secure fields (docs/features/capture-privacy.md, item 21).
      const refused = await record({
        action: "start",
        app: String(pids.target),
        windowId: suiteContext.targetWindow,
        engine: "recording_output",
        directory: recordings,
      });
      check(
        "recording_output is refused: it cannot fill secure fields",
        refused.error?.code === "recording_redaction_unsupported",
        refused.error,
      );
    }
    // auto uses the asset writer on every macOS version.
    for (const engine of ["auto", "asset_writer"]) {
      const requestedAt = Date.now();
      const started = await record({
        action: "start",
        app: String(pids.target),
        windowId: suiteContext.targetWindow,
        engine,
        directory: recordings,
        fps: 15,
      });
      if (!started.ok)
        steps.push({
          windowsAtFailure: (
            await call("macos_observe", { app: String(pids.target) })
          ).data.windows,
        });
      const recording = started.data.recording as Recording | undefined;
      check(
        `${engine}: recording started`,
        started.ok && recording?.state === "recording",
        started.error ?? recording,
      );
      const status = await record({ action: "status" });
      const live = (status.data.recordings as Recording[] | undefined)?.find(
        (row) => row.recordingId === recording?.recordingId,
      );
      check(
        `${engine}: status shows the live recording`,
        live?.state === "recording",
        live,
      );
      // Recording time is what the file must show (15 fps: about 45 frames).
      await Bun.sleep(3000);
      const stopped = await record({
        action: "stop",
        recordingId: recording?.recordingId,
      });
      // At most the wall time from the start request to the stop answer: slow calls in a VM made a
      // fixed upper bound fail (8.6 s in gate-a5787ea's first lease-video run).
      const wallSeconds = (Date.now() - requestedAt) / 1000;
      // macOS 27 adds an untitled "Siri Waveform Orb" dialog window to AppKit apps some time after
      // launch; it must not count as an app window, or calls without windowId fail.
      const windowsAfterStop = (
        await call("macos_observe", { app: String(pids.target) })
      ).data.windows as { windowId: number }[];
      check(
        `${engine}: the single-window target still resolves to one window`,
        windowsAfterStop.length === 1 &&
          windowsAfterStop[0]?.windowId === suiteContext.targetWindow,
        windowsAfterStop,
      );
      const media = verifyFile(
        engine,
        stopped.data.recording as Recording | undefined,
        [2.5, wallSeconds + 0.5],
      );
      check(
        `${engine}: frames show the window changing`,
        Boolean(
          media &&
            media.decodedFrames >= 20 &&
            media.changedFrames >= 10 &&
            media.firstLastMeanDifference > 1,
        ),
        media,
      );
    }
    // Duration bound.
    // Without windowId: the app's one window is chosen.
    const bounded = await record({
      action: "start",
      app: String(pids.target),
      engine: "asset_writer",
      directory: recordings,
      maxDurationMs: 1500,
    });
    const boundedId = (bounded.data.recording as Recording | undefined)
      ?.recordingId;
    const boundedDone = await until(
      async () =>
        (
          (await record({ action: "status" })).data.recordings as Recording[]
        ).find((row) => row.recordingId === boundedId),
      (row) => ["completed", "failed"].includes(row?.state ?? ""),
      "bounded recording stopped by itself",
      6000,
    ).catch(() => undefined);
    check(
      "maxDurationMs stops the recording",
      boundedDone?.stopReason === "max_duration",
      boundedDone,
    );
    verifyFile("max_duration", boundedDone, [1.2, 2.3]);
    // turn_ended, default directory (artifacts/recordings under the server's working directory).
    const turn = await record({ action: "start", app: String(pids.target) });
    const turnId = (turn.data.recording as Recording | undefined)?.recordingId;
    await Bun.sleep(1500);
    await call("turn_ended");
    const turnDone = (
      (await record({ action: "status" })).data.recordings as Recording[]
    ).find((row) => row.recordingId === turnId);
    check(
      "turn_ended stops the recording",
      turnDone?.stopReason === "turn_ended",
      turnDone,
    );
    check(
      "default directory is artifacts/recordings under the server cwd",
      Boolean(turnDone?.path.startsWith(resolve(dir, "artifacts/recordings/"))),
      turnDone?.path,
    );
    verifyFile("turn_ended", turnDone, [1.0, 3.0]);
    // Per-app Stop from the menu-bar item, pressed through Accessibility like a user: opening
    // the menu-bar menu can disturb a full-screen app, so it is a foreground step.
    if (!foregroundTests) skipped("per-app Stop stops the recording");
    else {
      const appStop = await record({
        action: "start",
        app: String(pids.target),
        windowId: suiteContext.targetWindow,
        directory: recordings,
      });
      const appStopId = (appStop.data.recording as Recording | undefined)
        ?.recordingId;
      const appStopStarted = Date.now();
      await Bun.sleep(1500);
      const menu = spawnSync(
        menuHelper,
        [
          "menu",
          String((await permissions()).pid),
          "Lease Video Target",
          "Stop using Lease Video Target",
        ],
        { encoding: "utf8" },
      );
      const menuResult = JSON.parse(menu.stdout || "{}");
      if (menuResult.ok !== true)
        blocked("per-app Stop stops the recording", {
          menu: menuResult,
          note: "the test process needs Accessibility to press the menu",
        });
      else {
        const appStopDone = await until(
          async () =>
            (
              (await record({ action: "status" })).data
                .recordings as Recording[]
            ).find((row) => row.recordingId === appStopId),
          (row) => ["completed", "failed"].includes(row?.state ?? ""),
          "per-app stop",
          // Finalizing may take up to the worker's 8 s finish timeout.
          12000,
        ).catch(() => undefined);
        check(
          "per-app Stop stops the recording",
          appStopDone?.stopReason === "app_stopped_by_user",
          appStopDone,
        );
        // The file lasts from start to the Stop, which opening the menu delays on a slow Mac.
        verifyFile("per-app Stop", appStopDone, [
          1.0,
          (Date.now() - appStopStarted) / 1000 + 0.5,
        ]);
      }
    }
    await call("turn_ended");
    // Worker exit: SIGTERM to the isolated daemon finalizes the file before exiting.
    const exiting = await record({
      action: "start",
      app: String(pids.target),
      windowId: suiteContext.targetWindow,
      directory: recordings,
      engine: "asset_writer",
    });
    const exitingRow = exiting.data.recording as Recording | undefined;
    await Bun.sleep(1500);
    const daemonPid = Number((await permissions()).pid);
    assert.ok(isolatedDaemon(daemonPid), "only signal the isolated daemon");
    process.kill(daemonPid, "SIGTERM");
    await until(
      async () => {
        try {
          process.kill(daemonPid, 0);
          return false;
        } catch {
          return true;
        }
      },
      Boolean,
      "daemon exited after SIGTERM",
      15000,
    );
    const finalPath = exitingRow?.finalPath ?? "";
    check(
      "SIGTERM finalized the recording before the worker exited",
      existsSync(finalPath) &&
        !existsSync(finalPath.replace(/\.mp4$/, ".partial.mp4")),
      { finalPath, files: await readdir(recordings) },
    );
    const exitMedia = existsSync(finalPath) ? probe(finalPath) : undefined;
    check(
      "SIGTERM recording is playable",
      Boolean(
        exitMedia?.playable &&
          exitMedia.readerStatus === "completed" &&
          exitMedia.durationSeconds >= 1,
      ),
      exitMedia,
    );
    // Operator Stop (a fresh daemon starts on the next call); the menu is a foreground step.
    const operator = await record({
      action: "start",
      app: String(pids.target),
      windowId: suiteContext.targetWindow,
      directory: recordings,
    });
    const operatorId = (operator.data.recording as Recording | undefined)
      ?.recordingId;
    check(
      "recording starts again on a fresh daemon",
      operator.ok,
      operator.error,
    );
    await Bun.sleep(1500);
    const freshPid = Number((await permissions()).pid);
    const stopAll = !foregroundTests
      ? undefined
      : JSON.parse(
          spawnSync(
            menuHelper,
            ["menu", String(freshPid), "Stop all computer use"],
            { encoding: "utf8" },
          ).stdout || "{}",
        );
    if (!stopAll) {
      skipped("operator Stop stops the recording");
      const stopped = await record({ action: "stop", recordingId: operatorId });
      verifyFile(
        "stop on a fresh daemon",
        stopped.data.recording as Recording | undefined,
        [1.0, 4.0],
      );
    } else if (stopAll.ok !== true)
      blocked("operator Stop stops the recording", stopAll);
    else {
      // Stop all also pauses computer use, which refuses every call (status too) until Resume.
      await Bun.sleep(1000);
      const resumed = JSON.parse(
        spawnSync(
          menuHelper,
          ["menu", String(freshPid), "Resume computer use"],
          {
            encoding: "utf8",
          },
        ).stdout || "{}",
      );
      steps.push({ resumeAfterOperatorStop: resumed });
      const operatorDone = await until(
        async () =>
          (
            (await record({ action: "status" })).data.recordings as Recording[]
          ).find((row) => row.recordingId === operatorId),
        (row) => ["completed", "failed"].includes(row?.state ?? ""),
        "operator stop",
        12000,
      ).catch(() => undefined);
      check(
        "operator Stop stops the recording",
        operatorDone?.stopReason === "operator_stop",
        operatorDone,
      );
      verifyFile("operator Stop", operatorDone, [1.0, 4.0]);
    }
  }
}
