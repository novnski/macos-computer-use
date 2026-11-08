// Native regression: SCK idle samples fill time slots before stop; stop must not count
// that elapsed span again. Keep the existing playable-media and duration bound unchanged.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { productLaunch } from "../scripts/product-entrypoints.js";
import { queryWorker } from "../src/native.js";
import {
  assertUserFocusKept,
  type BackgroundApp,
  frontmostApp,
  launchInBackground,
} from "./focus-guard.js";

import { signForTests } from "./sign.js";
import { socketPath } from "./socket-dir.js";
import {
  endFixturesOnExit,
  removeStoppedSocket,
  stageTestWorker,
  waitForConsentSettled,
} from "./test-worker.js";

assert.equal(process.env.MACOS_COMPUTER_USE_E2E_VM, "1", "guest-only");
const root = resolve(import.meta.dir, "..");
const artifact = resolve(root, `artifacts/recording-idle-${Date.now()}`);
await mkdir(artifact, { recursive: true });
const socket = socketPath("recording-idle.sock");
await stageTestWorker(root);
process.env.MACOS_COMPUTER_USE_SOCKET_PATH = socket;
process.env.MACOS_COMPUTER_USE_WORKER_MODE = "daemon";
const client = new Client({ name: "recording-idle-e2e", version: "1" });
const records: unknown[] = [];
const trials: unknown[] = [];
let fixture: BackgroundApp | undefined;
let outcome = "failed";
let failure: string | undefined;
type Recording = {
  recordingId: string;
  state: string;
  path: string;
  frames: { idle: number; repeated: number; appended: number };
};
async function record(
  args: Record<string, unknown>,
): Promise<{ recording?: Recording; recordings?: Recording[] }> {
  const r = await client.callTool({ name: "macos_record", arguments: args });
  records.push({ args, response: r.structuredContent });
  assert(!r.isError, JSON.stringify(r.structuredContent));
  return (
    r.structuredContent as {
      data: { recording?: Recording; recordings?: Recording[] };
    }
  ).data;
}
try {
  const probe = resolve(artifact, "video-probe");
  execFileSync(
    "xcrun",
    ["swiftc", "-swift-version", "5", "e2e/LeaseVideoTools.swift", "-o", probe],
    { cwd: root, stdio: ["ignore", "ignore", "pipe"] },
  );
  await client.connect(
    new StdioClientTransport({
      ...productLaunch(root, "mcp", {
        ...process.env,
        MACOS_COMPUTER_USE_TOOL_PROFILE: "full",
      } as Record<string, string>),
      stderr: "pipe",
    }),
  );
  const before = frontmostApp();
  const app = resolve(root, "build/Recording Idle Fixture.app");
  await mkdir(resolve(app, "Contents/MacOS"), { recursive: true });
  await writeFile(
    resolve(app, "Contents/Info.plist"),
    `<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>dev.novnski.macos-computer-use.fixture.recording-idle.target</string><key>CFBundleName</key><string>Recording Idle Fixture</string><key>CFBundleExecutable</key><string>fixture</string><key>CFBundlePackageType</key><string>APPL</string></dict></plist>`,
  );
  execFileSync(
    "xcrun",
    [
      "swiftc",
      "-swift-version",
      "5",
      "e2e/LeaseVideoFixture.swift",
      "-o",
      resolve(app, "Contents/MacOS/fixture"),
    ],
    { cwd: root, stdio: ["ignore", "ignore", "pipe"] },
  );
  signForTests(app);
  const statePath = resolve(artifact, "fixture-state.json");
  const state = async () =>
    JSON.parse(await readFile(statePath, "utf8")) as {
      pid: number;
      animationFrame: number;
    };
  fixture = await launchInBackground(
    app,
    [statePath],
    async () => (await state()).pid,
  );
  const readyDeadline = Date.now() + 5000;
  while ((await state()).animationFrame < 3 && Date.now() < readyDeadline)
    await Bun.sleep(50);
  assert((await state()).animationFrame >= 3);
  endFixturesOnExit(resolve(root, "build"));
  let exercisedIdle = false;
  for (let trial = 0; trial < 3; trial++) {
    await Bun.sleep(300);
    const began = performance.now();
    const started: Recording | undefined = (
      await record({
        action: "start",
        app: String(fixture.pid),
        engine: "asset_writer",
        fps: 15,
        directory: resolve(artifact, "recordings"),
      })
    ).recording;
    assert(started?.state === "recording");
    await Bun.sleep(3000);
    const live: Recording | undefined = (
      await record({ action: "status" })
    ).recordings?.find((r) => r.recordingId === started.recordingId);
    const ended: Recording | undefined = (
      await record({ action: "stop", recordingId: started.recordingId })
    ).recording;
    const elapsedSeconds = (performance.now() - began) / 1000;
    assert(ended?.state === "completed", JSON.stringify(ended));
    const media = JSON.parse(
      execFileSync(probe, ["probe", ended.path, resolve(artifact, "frames")], {
        encoding: "utf8",
      }),
    ) as {
      playable: boolean;
      readerStatus: string;
      durationSeconds: number;
      decodedFrames: number;
    };
    trials.push({ trial, elapsedSeconds, live, ended, media });
    assert(media.playable && media.readerStatus === "completed");
    assert(
      media.durationSeconds >= 2.5 &&
        media.durationSeconds <= elapsedSeconds + 0.5,
      JSON.stringify(trials),
    );
    assert(media.decodedFrames >= 20);
    if ((live?.frames.idle ?? 0) > 0 && (live?.frames.repeated ?? 0) > 0)
      exercisedIdle = true;
  }

  // OS versions can emit complete buffers for unchanged content rather than idle
  // callbacks. Keep that mix in evidence; assert the public duration contract.
  const bounded = (
    await record({
      action: "start",
      app: String(fixture.pid),
      engine: "asset_writer",
      fps: 15,
      directory: resolve(artifact, "recordings"),
      maxDurationMs: 1500,
    })
  ).recording;
  assert(bounded?.state === "recording");
  let stopped: Recording | undefined;
  const stopDeadline = performance.now() + 6000;
  while (performance.now() < stopDeadline) {
    stopped = (await record({ action: "status" })).recordings?.find(
      (r) => r.recordingId === bounded.recordingId,
    );
    if (stopped?.state === "completed" || stopped?.state === "failed") break;
    await Bun.sleep(50);
  }
  assert(
    stopped?.state === "completed",
    "maxDurationMs must stop and finalize without an explicit stop",
  );
  const boundedMedia = JSON.parse(
    execFileSync(probe, ["probe", stopped.path, resolve(artifact, "frames")], {
      encoding: "utf8",
    }),
  ) as { playable: boolean; readerStatus: string; durationSeconds: number };
  trials.push({
    maxDurationMs: 1500,
    ended: stopped,
    media: boundedMedia,
    observedIdleAndRepeats: exercisedIdle,
  });
  assert(boundedMedia.playable && boundedMedia.readerStatus === "completed");
  assert(
    boundedMedia.durationSeconds >= 1.2 && boundedMedia.durationSeconds <= 2.3,
    JSON.stringify(boundedMedia),
  );
  assertUserFocusKept(before, "recording idle duration");
  outcome = "passed";
} catch (error) {
  failure = String(error);
  process.exitCode = 1;
} finally {
  await client.callTool({ name: "turn_ended", arguments: {} }).catch(() => {});
  fixture?.kill();
  await client.close().catch(() => {});
  await waitForConsentSettled(() => queryWorker("permissions", socket));
  await queryWorker("shutdown_if_idle", socket).catch(() => {});
  await removeStoppedSocket(socket, () => queryWorker("permissions", socket));
  await writeFile(
    resolve(artifact, "result.json"),
    JSON.stringify({ outcome, failure, trials, records }, null, 2),
  );
  console.log(
    JSON.stringify({ outcome, failure, trials: trials.length, artifact }),
  );
}
