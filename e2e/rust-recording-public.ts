// Public session-video options use the same actual native capture/writer as migration probes.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, stat, writeFile } from "node:fs/promises";
import { basename, resolve, sep } from "node:path";
import type { Client } from "@modelcontextprotocol/client";

type Status = {
  recordingId: string;
  state: string;
  engine: string;
  path: string | null;
  durationSeconds: number;
  frames: number;
  maxDurationMs: number;
  stopReason: string | null;
};
export async function publicRecordingEvidence(
  client: Client,
  app: string,
  windowId: number,
  probe: string,
  maskQuery: string,
  artifact: string,
) {
  const directory = resolve(artifact, "public-caller-directory");
  await mkdir(directory, { recursive: true, mode: 0o755 });
  const initialMode = (await stat(directory)).mode & 0o777;
  const receipts: unknown[] = [];
  async function call(args: Record<string, unknown>) {
    const reply = await client.callTool(
      { name: "macos_record", arguments: args },
      { timeout: 25_000 },
    );
    receipts.push({ args, reply });
    await writeFile(
      resolve(artifact, "public-recording-receipts.json"),
      JSON.stringify(receipts, null, 2),
    );
    assert.notEqual(reply.isError, true, JSON.stringify(reply));
    return (
      reply.structuredContent as {
        data: { recording?: Status; recordings?: Status[] };
      }
    ).data;
  }
  const base = {
    app,
    windowId,
    directory,
    maxBytes: 16 * 1024 * 1024,
    engine: "auto",
  };
  const result = await call({
    ...base,
    action: "start",
    fps: 10,
    maxDurationMs: 500,
    label: "short dispatch",
  });
  assert.ok(result.recording);
  let terminal = result.recording;
  const deadline = performance.now() + 20_000;
  while (
    ["starting", "recording", "finishing"].includes(terminal.state) &&
    performance.now() < deadline
  ) {
    const status = await call({
      action: "status",
      recordingId: terminal.recordingId,
    });
    assert.ok(status.recording);
    terminal = status.recording;
    if (["starting", "recording", "finishing"].includes(terminal.state))
      await Bun.sleep(25);
  }
  assert.equal(terminal.state, "completed", JSON.stringify(terminal));
  assert.equal(terminal.maxDurationMs, 500);
  assert.ok(terminal.path);
  assert.ok(terminal.path.startsWith(`${directory}${sep}`));
  assert.match(basename(terminal.path), /shortdispatch/);
  assert.equal(
    (await stat(directory)).mode & 0o777,
    initialMode,
    "Recording changed caller directory permissions",
  );
  assert.equal((await stat(terminal.path)).mode & 0o777, 0o600);
  assert.equal((await stat(resolve(terminal.path, ".."))).mode & 0o777, 0o700);
  const video = JSON.parse(
    execFileSync(
      probe,
      [terminal.path, maskQuery, resolve(artifact, "public-short-decoded")],
      { encoding: "utf8", timeout: 25_000 },
    ),
  ) as {
    playable: boolean;
    readerCompleted: boolean;
    durationSeconds: number;
    error?: string;
    frames: { maskMin: number[]; maskMax: number[] }[];
  };
  await writeFile(
    resolve(artifact, "public-short-video.json"),
    JSON.stringify({ terminal, video }, null, 2),
  );
  assert.equal(video.error, undefined);
  assert.equal(video.playable, true);
  assert.equal(video.readerCompleted, true);
  assert.ok(Math.abs(video.durationSeconds - 0.5) <= 0.11);
  assert.equal(video.frames.length, terminal.frames);
  assert.ok(
    video.frames.every(
      (frame) =>
        frame.maskMin.every((value) => value >= 108) &&
        frame.maskMax.every((value) => value <= 132),
    ),
  );
  const active: Status[] = [];
  for (let index = 0; index < 2; index++) {
    const reply = await call({
      ...base,
      action: "start",
      fps: 2,
      maxDurationMs: 20_000,
    });
    assert.ok(reply.recording);
    active.push(reply.recording);
  }
  const listed = await call({ action: "status" });
  assert.ok(listed.recordings);
  for (const recording of active)
    assert.ok(
      listed.recordings.some(
        (entry) => entry.recordingId === recording.recordingId,
      ),
    );
  const stopped = await call({ action: "stop" });
  assert.equal(stopped.recordings?.length, 2);
  assert.ok(
    stopped.recordings.every(
      (entry) =>
        entry.state === "completed" &&
        entry.path &&
        entry.stopReason === "requested",
    ),
  );
  await writeFile(
    resolve(artifact, "public-recording-result.json"),
    JSON.stringify(
      {
        outcome: "passed",
        exactDurationMs: 500,
        callerDirectoryMode: initialMode,
        shortRecording: terminal,
        stopped: stopped.recordings,
      },
      null,
      2,
    ),
  );
  return {
    shortRecording: terminal.recordingId,
    stopped: stopped.recordings.map((entry) => entry.recordingId),
  };
}
