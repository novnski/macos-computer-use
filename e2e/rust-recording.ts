// VM-only native recording evidence; never launch a fixture or capture on the user's host.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import {
  assertUserFocusKept,
  type BackgroundApp,
  frontmostApp,
  launchInBackground,
} from "./focus-guard.js";
import {
  assertMasksCoverNativeControls,
  expectedSecureMasks,
  nativeMaskPixels,
  nativePrivacyReceipt,
} from "./rust-capture-mask-oracle.js";
import type { CaptureMetadata } from "./rust-capture-pixels.js";
import {
  eventually,
  waitForNativeCaptureTree,
  waitForNativeTarget,
} from "./rust-capture-readiness.js";
import { migrationProbeEnvironment } from "./rust-environment.js";
import { recordingCancellationEvidence } from "./rust-recording-cancellation.js";
import { recordingOwnerEvidence } from "./rust-recording-owner.js";
import { recordingRaceEvidence } from "./rust-recording-races.js";
import { continuousRecordingEvidence } from "./rust-recording-stream.js";
import { signForTests } from "./sign.js";

assert.equal(process.env.MACOS_COMPUTER_USE_E2E_VM, "1", "run through vm-e2e");
assert.equal(
  execFileSync("/usr/sbin/sysctl", ["-n", "kern.hv_vmm_present"], {
    encoding: "utf8",
  }).trim(),
  "1",
);
const root = resolve(import.meta.dir, "..");
const artifact = resolve(root, `artifacts/rust-recording-${Date.now()}`);
const privateDirectory = resolve(artifact, "private");
const recordings = resolve(privateDirectory, "recordings");
const domain = `dev.novnski.macos-computer-use.recording.e2e.${process.pid}`;
const bundle = "dev.novnski.macos-computer-use.recording.capture-granted";
await mkdir(recordings, { recursive: true, mode: 0o700 });
const app = resolve(privateDirectory, "Recording Fixture.app");
const binary = resolve(app, "Contents/MacOS/fixture");
await mkdir(resolve(app, "Contents/MacOS"), { recursive: true });
execFileSync(
  "xcrun",
  [
    "swiftc",
    "-swift-version",
    "5",
    "e2e/CapturePrivacyFixture.swift",
    "-o",
    binary,
  ],
  { cwd: root },
);
await writeFile(
  resolve(app, "Contents/Info.plist"),
  `<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>${bundle}</string><key>CFBundleName</key><string>Recording Fixture</string><key>CFBundleExecutable</key><string>fixture</string><key>CFBundlePackageType</key><string>APPL</string></dict></plist>`,
);
signForTests(app);
const probe = resolve(privateDirectory, "video-probe");
execFileSync(
  "xcrun",
  [
    "swiftc",
    "-swift-version",
    "5",
    "e2e/RustRecordingProbe.swift",
    "-o",
    probe,
  ],
  { cwd: root },
);
signForTests(probe);
type Status = {
  recordingId: string;
  state: string;
  windowId: number;
  app: { pid: number };
  frames: number;
  redactedFrames: number;
  maxRedactions: number;
  path: string | null;
  bytes: number;
  durationSeconds: number;
  stopReason: string | null;
  errorCode: string | null;
};
type Session = { client: Client; transport: StdioClientTransport };
const sessions: Session[] = [];
const checks: Record<string, unknown>[] = [];
let fixture: BackgroundApp | undefined;
let outcome = "failed";
let serverStderr = "";
const userFront = frontmostApp();
const statePath = resolve(privateDirectory, "fixture.json");
async function session() {
  const client = new Client({ name: "rust-recording-e2e", version: "1" });
  const transport = new StdioClientTransport({
    command: resolve(root, "dist/mcu-server"),
    env: migrationProbeEnvironment({
      ...Object.fromEntries(
        Object.entries(process.env).filter(
          (entry): entry is [string, string] => entry[1] !== undefined,
        ),
      ),
      MACOS_COMPUTER_USE_MIGRATION_PROBE: "1",
      MACOS_COMPUTER_USE_TOOL_PROFILE: "full",
      MACOS_COMPUTER_USE_MIGRATION_SETTINGS_DOMAIN: domain,
      MACOS_COMPUTER_USE_RECORDING_DIRECTORY: recordings,
      MACOS_COMPUTER_USE_TRACE_FILE: resolve(privateDirectory, "trace.jsonl"),
      MACOS_COMPUTER_USE_LOG_STDERR: "0",
    }),
    stderr: "pipe",
  });
  transport.stderr?.on("data", (chunk) => {
    serverStderr += String(chunk);
  });
  await client.connect(transport);
  const result = { client, transport };
  sessions.push(result);
  return result;
}
async function call(
  connection: Session,
  name: string,
  args: Record<string, unknown> = {},
) {
  return connection.client.callTool(
    { name: `mcu_rust_recording_${name}`, arguments: args },
    { timeout: 25_000 },
  );
}
async function data(
  connection: Session,
  name: string,
  args: Record<string, unknown> = {},
): Promise<Status> {
  const reply = await call(connection, name, args);
  assert.equal(reply.isError, false, JSON.stringify(reply));
  return (reply.structuredContent as { data: Status }).data;
}
async function until<T>(
  read: () => Promise<T>,
  matches: (value: T) => boolean,
  label: string,
  ms = 20_000,
): Promise<T> {
  const end = performance.now() + ms;
  while (performance.now() < end) {
    const value = await read();
    if (matches(value)) return value;
    await Bun.sleep(10);
  }
  throw new Error(`Timed out: ${label}`);
}
async function partials() {
  const found: string[] = [];
  for (const name of await readdir(recordings)) {
    const path = resolve(recordings, name, "recording.partial.mp4");
    if (existsSync(path)) found.push(path);
  }
  return found;
}
async function refuse(
  connection: Session,
  name: string,
  args: Record<string, unknown>,
  code: string,
) {
  const reply = await call(connection, name, args);
  assert.equal(reply.isError, true);
  assert.match(JSON.stringify(reply), new RegExp(code));
  assert.equal(
    reply.content.some((block) => block.type === "image"),
    false,
  );
  checks.push({ name: code, outcome: "refused" });
}
try {
  fixture = await launchInBackground(app, [statePath], async () =>
    existsSync(statePath)
      ? (JSON.parse(await readFile(statePath, "utf8")) as { pid: number }).pid
      : undefined,
  );
  const connection = await session();
  await waitForNativeTarget(connection.client, fixture.pid);
  await eventually(
    async () =>
      JSON.parse(await readFile(statePath, "utf8")).compositorReady === true,
    "independent recording fixture geometry did not reach Quartz",
  );
  await waitForNativeCaptureTree(
    connection.client,
    fixture.pid,
    "privacy-secret",
  );
  const fixtureState = await nativePrivacyReceipt(statePath, fixture.pid);
  await writeFile(
    resolve(artifact, "native-privacy-oracle.json"),
    `${JSON.stringify(fixtureState, null, 2)}\n`,
  );
  const args = {
    app: String(fixture.pid),
    window_id: fixtureState.windowNumber,
    fps: 2,
    max_duration_seconds: 8,
  };
  const screenshot = await connection.client.callTool({
    name: "mcu_rust_screenshot",
    arguments: { app: args.app, window_id: args.window_id },
  });
  assert.equal(screenshot.isError, false, JSON.stringify(screenshot));
  const metadata = JSON.parse(
    screenshot.content.find((block) => block.type === "text")?.text ?? "{}",
  ) as CaptureMetadata;
  assert.equal(metadata.app.pid, fixtureState.pid);
  assert.equal(metadata.windowId, fixtureState.windowNumber);
  const expectedMasks = expectedSecureMasks(fixtureState);
  const started = await data(connection, "start", args);
  assert.equal(started.state, "recording");
  assert.equal(started.app.pid, fixture.pid);
  assert.equal(started.windowId, args.window_id);
  assert.equal(started.path, null);
  assert.equal(
    (await data(connection, "status")).recordingId,
    started.recordingId,
  );
  const second = await data(connection, "start", args);
  await refuse(connection, "start", args, "recording_already_active");
  assert.equal(
    (await data(connection, "stop", { recording_id: second.recordingId }))
      .state,
    "completed",
  );
  const foreign = await session();
  await refuse(
    foreign,
    "status",
    { recording_id: started.recordingId },
    "recording_not_found",
  );
  await refuse(
    foreign,
    "stop",
    { recording_id: started.recordingId },
    "recording_not_found",
  );
  const completed = await until(
    () => data(connection, "status", { recording_id: started.recordingId }),
    (value) => value.state === "completed" || value.state === "failed",
    "duration-bounded recording",
  );
  assert.equal(completed.state, "completed", JSON.stringify(completed));
  assert.equal(completed.stopReason, "max_duration");
  assert.ok(completed.path);
  assert.ok(completed.frames >= 3);
  assert.equal(completed.redactedFrames, completed.frames);
  assert.equal(completed.maxRedactions, 1);
  assert.equal((await stat(completed.path)).mode & 0o777, 0o600);
  assert.equal((await stat(resolve(completed.path, ".."))).mode & 0o777, 0o700);
  assert.deepEqual(
    await nativePrivacyReceipt(
      statePath,
      fixture.pid,
      fixtureState.windowNumber,
    ),
    fixtureState,
    "independent native privacy geometry changed across recording",
  );
  // H.264 is lossy: retain ±12 RGB tolerance, but include every independently padded edge.
  const independentMask = nativeMaskPixels(
    expectedMasks[0],
    fixtureState.windowFrame,
    metadata.pixelWidth,
    metadata.pixelHeight,
  );
  const query = resolve(privateDirectory, "mask.json");
  await writeFile(query, JSON.stringify(independentMask));
  const video = JSON.parse(
    execFileSync(probe, [completed.path, query, resolve(artifact, "decoded")], {
      encoding: "utf8",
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
  await writeFile(
    resolve(artifact, "video.json"),
    JSON.stringify(
      {
        oracle: fixtureState,
        stillMetadata: metadata,
        independentMask,
        ...video,
      },
      null,
      2,
    ),
  );
  // Window capture metadata uses AX coordinates; headless guests may expose a different AX
  // origin than Quartz. Only rebase the *reported* mask for this metadata check. Expected
  // pixel queries above always use the independently converted native window/control bounds.
  assertMasksCoverNativeControls(
    expectedMasks,
    metadata.redactedRegions.map((region) => ({
      ...region,
      x: region.x - metadata.frame.x + fixtureState.windowFrame.x,
      y: region.y - metadata.frame.y + fixtureState.windowFrame.y,
    })),
  );
  assert.equal(video.error, undefined);
  assert.equal(video.playable, true);
  assert.equal(video.readerCompleted, true);
  assert.equal(video.audioTracks, 0);
  assert.equal(video.videoTracks, 1);
  assert.equal(video.frames.length, completed.frames);
  assert.ok(Math.abs(video.durationSeconds - completed.durationSeconds) < 0.1);
  for (const frame of video.frames) {
    assert.ok(frame.greenPixels > 20_000);
    assert.ok(
      frame.maskMin.every((value) => value >= 108),
      JSON.stringify(frame),
    );
    assert.ok(
      frame.maskMax.every((value) => value <= 132),
      JSON.stringify(frame),
    );
  }
  checks.push({ name: "playable_masked_video", status: completed, video });
  const continuous = await continuousRecordingEvidence(
    connection.client,
    args,
    probe,
    query,
    artifact,
  );
  checks.push({ name: "continuous_native_stream", evidence: continuous });
  // The continuous recordings belong to this session too; the newest one is what a status read
  // without an ID must still return after a cancelled start.
  const newestBeforeCancel = continuous.at(-1)?.status.recordingId;
  assert.ok(newestBeforeCancel, "continuous evidence recorded no status");
  assert.deepEqual(
    await data(connection, "stop", { recording_id: completed.recordingId }),
    completed,
  );
  checks.push({
    name: "caller_start_cancellation",
    evidence: await recordingCancellationEvidence(
      connection.client,
      root,
      privateDirectory,
      newestBeforeCancel,
    ),
  });
  await refuse(
    connection,
    "start",
    { ...args, audio: true },
    "recording_audio_unsupported",
  );
  await refuse(
    connection,
    "start",
    { ...args, engine: "recording_output" },
    "recording_engine_unsupported",
  );
  await refuse(
    connection,
    "start",
    { ...args, fps: 31 },
    "invalid_recording_bounds",
  );
  await refuse(
    connection,
    "start",
    { ...args, max_duration_seconds: 1801 },
    "invalid_recording_bounds",
  );
  await refuse(
    connection,
    "start",
    { ...args, max_bytes: 65_535 },
    "invalid_recording_bounds",
  );
  const explicit = await data(connection, "start", {
    ...args,
    max_duration_seconds: 30,
  });
  const stopped = await data(connection, "stop", {
    recording_id: explicit.recordingId,
  });
  assert.equal(stopped.state, "completed");
  assert.equal(stopped.stopReason, "requested");
  checks.push({ name: "explicit_stop", status: stopped });
  const disconnected = await data(connection, "start", {
    ...args,
    max_duration_seconds: 30,
  });
  await connection.client.close();
  await until(
    partials,
    (paths) => paths.length === 0,
    "disconnect removes partials",
  );
  assert.equal(
    existsSync(resolve(recordings, disconnected.recordingId, "recording.mp4")),
    false,
  );
  checks.push({
    name: "disconnect_cleanup",
    recordingId: disconnected.recordingId,
  });
  const crash = await session();
  const crashed = await data(crash, "start", {
    ...args,
    max_duration_seconds: 30,
  });
  const crashPid = crash.transport.pid;
  assert.ok(crashPid, "transport exposes exact child PID");
  process.kill(crashPid, "SIGKILL");
  await until(
    async () => {
      try {
        process.kill(crashPid, 0);
        return false;
      } catch {
        return true;
      }
    },
    Boolean,
    "crashed embedded engine exits before recovery",
  );
  await until(
    async () => (await partials()).length,
    (count) => count === 1,
    "crashed private partial retained before recovery",
  );
  const recovery = await session();
  await until(
    partials,
    (paths) => paths.length === 0,
    "next engine launch removes abandoned partial",
  );
  assert.equal(
    existsSync(resolve(recordings, crashed.recordingId, "recording.mp4")),
    false,
  );
  checks.push({ name: "crash_recovery", recordingId: crashed.recordingId });
  checks.push({
    name: "app_owned_lifecycle",
    evidence: await recordingOwnerEvidence({
      root,
      directory: privateDirectory,
      recordings,
      domain,
      args,
      videoProbe: probe,
      maskQuery: query,
    }),
  });
  checks.push({
    name: "admission_error_and_publication_races",
    evidence: await recordingRaceEvidence({
      root,
      directory: privateDirectory,
      domain,
      fixtureApp: app,
      videoProbe: probe,
      maskQuery: query,
      args,
    }),
  });
  // A privacy preference changed during the recording must discard all accumulated media.
  const excluded = await data(recovery, "start", {
    ...args,
    max_duration_seconds: 30,
  });
  const json = resolve(privateDirectory, "settings.json"),
    plist = resolve(privateDirectory, "settings.plist");
  await writeFile(
    json,
    JSON.stringify({ ConsentApps: { [bundle]: { neverCapture: true } } }),
  );
  execFileSync("plutil", ["-convert", "xml1", "-o", plist, json]);
  execFileSync("defaults", ["import", domain, plist]);
  const failed = await until(
    () => data(recovery, "status", { recording_id: excluded.recordingId }),
    (value) => value.state === "failed",
    "privacy change stops recording",
  );
  assert.equal(failed.errorCode, "capture_excluded");
  assert.equal(failed.path, null);
  await until(
    partials,
    (paths) => paths.length === 0,
    "privacy failure removes partials",
  );
  checks.push({ name: "live_privacy_refusal", status: failed });
  assertUserFocusKept(userFront, "Rust recording");
  outcome = "passed";
} finally {
  for (const connection of sessions)
    await connection.client.close().catch(() => {});
  fixture?.kill();
  await fixture?.exited;
  try {
    execFileSync("defaults", ["delete", domain], { stdio: "ignore" });
  } catch {}
  await writeFile(
    resolve(artifact, "result.json"),
    `${JSON.stringify({ outcome, checks, recordings }, null, 2)}\n`,
  );
  await writeFile(resolve(privateDirectory, "server-stderr.log"), serverStderr);
}
console.log(`rust recording passed: ${artifact}`);
