// Existing native-video oracle extracted without changing assertions or artifact fields.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { stat } from "node:fs/promises";
import { resolve } from "node:path";
import type { RecordingState } from "./rust-recording-wire.js";

type Until = <T>(
  read: () => Promise<T>,
  accepts: (value: T) => boolean,
  label: string,
) => Promise<T>;

export async function recordingMediaEvidence(
  value: RecordingState,
  {
    recordings,
    directory,
    videoProbe,
    maskQuery,
    until,
  }: {
    recordings: string;
    directory: string;
    videoProbe: string;
    maskQuery: string;
    until: Until;
  },
) {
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
    execFileSync(videoProbe, [value.path, maskQuery, decoded], {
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
