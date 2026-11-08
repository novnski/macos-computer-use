// Native SCStream and AVAssetWriter E2E continuation. Decodes every actual video frame;
// synthetic timing/pixels cannot pass. The shared fixture supplies independent secure geometry.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, stat, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import type { Client } from "@modelcontextprotocol/client";

type Status = {
  recordingId: string;
  state: string;
  engine: string;
  frames: number;
  redactedFrames: number;
  path: string | null;
  durationSeconds: number;
  errorCode: string | null;
  stopReason: string | null;
};
export async function continuousRecordingEvidence(
  client: Client,
  args: Record<string, unknown>,
  probe: string,
  maskQuery: string,
  artifact: string,
) {
  const directory = resolve(artifact, "continuous-stream");
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const receipts: unknown[] = [];
  async function call(
    action: string,
    arguments_: Record<string, unknown>,
  ): Promise<Status> {
    const reply = await client.callTool(
      { name: `mcu_rust_recording_${action}`, arguments: arguments_ },
      { timeout: 25_000 },
    );
    receipts.push({ action, arguments: arguments_, reply });
    await writeFile(
      resolve(directory, "receipts.json"),
      JSON.stringify(receipts, null, 2),
    );
    assert.notEqual(reply.isError, true, JSON.stringify(reply));
    return (reply.structuredContent as { data: Status }).data;
  }
  const results: {
    fps: number;
    status: Status;
    decoded: string;
    framesChecked: number;
  }[] = [];
  // Both rates must use a continuous native source; neither is the low-rate screenshot path.
  for (const fps of [10, 30]) {
    const startedAt = performance.now();
    const started = await call("start", {
      ...args,
      fps,
      max_duration_seconds: 3,
      max_bytes: 32 * 1024 * 1024,
    });
    assert.equal(started.engine, "sck_stream_asset_writer");
    let terminal = started;
    const deadline = performance.now() + 20_000;
    while (
      ["starting", "recording", "finishing"].includes(terminal.state) &&
      performance.now() < deadline
    ) {
      terminal = await call("status", { recording_id: started.recordingId });
      if (["starting", "recording", "finishing"].includes(terminal.state))
        await Bun.sleep(25);
    }
    assert.equal(terminal.state, "completed", JSON.stringify(terminal));
    assert.equal(terminal.stopReason, "max_duration");
    assert.ok(terminal.path);
    assert.ok(
      terminal.frames >= fps * 2,
      "Continuous timeline lost idle wall-clock time",
    );
    assert.equal(terminal.redactedFrames, terminal.frames);
    assert.equal((await stat(terminal.path)).mode & 0o777, 0o600);
    const decoded = resolve(directory, `fps-${fps}`);
    const video = JSON.parse(
      execFileSync(probe, [terminal.path, maskQuery, decoded], {
        encoding: "utf8",
        timeout: 30_000,
      }),
    ) as {
      playable: boolean;
      readerCompleted: boolean;
      error?: string;
      audioTracks: number;
      videoTracks: number;
      durationSeconds: number;
      frames: {
        time: number;
        maskMin: number[];
        maskMax: number[];
        greenPixels: number;
      }[];
    };
    await writeFile(
      resolve(directory, `fps-${fps}.json`),
      JSON.stringify(
        { status: terminal, elapsedMs: performance.now() - startedAt, video },
        null,
        2,
      ),
    );
    assert.equal(video.error, undefined);
    assert.equal(video.playable, true);
    assert.equal(video.readerCompleted, true);
    assert.equal(video.audioTracks, 0);
    assert.equal(video.videoTracks, 1);
    assert.equal(video.frames.length, terminal.frames);
    assert.ok(Math.abs(video.durationSeconds - 3) <= 1 / fps + 0.1);
    for (const frame of video.frames) {
      assert.ok(frame.greenPixels > 20_000);
      assert.ok(frame.maskMin.every((value) => value >= 108));
      assert.ok(frame.maskMax.every((value) => value <= 132));
    }
    assert.ok(
      video.frames.every(
        (frame, index) => Math.abs(frame.time - index / fps) < 0.001,
      ),
    );
    results.push({
      fps,
      status: terminal,
      decoded,
      framesChecked: video.frames.length,
    });
  }
  await writeFile(
    resolve(directory, "result.json"),
    JSON.stringify(
      {
        outcome: "passed",
        nativeSource: "SCStream",
        physicalDisplayAcceptance: false,
        results,
      },
      null,
      2,
    ),
  );
  return results;
}
