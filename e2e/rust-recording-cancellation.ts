import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import type { Client } from "@modelcontextprotocol/client";
import { launchInBackground } from "./focus-guard.js";
import { eventually, waitForNativeTarget } from "./rust-capture-readiness.js";
import { signForTests } from "./sign.js";

export async function recordingCancellationEvidence(
  client: Client,
  root: string,
  directory: string,
  previousId: string,
) {
  const app = resolve(directory, "Slow Recording Fixture.app");
  const binary = resolve(app, "Contents/MacOS/fixture");
  const state = resolve(directory, "slow-recording.json");
  await mkdir(resolve(app, "Contents/MacOS"), { recursive: true });
  execFileSync(
    "xcrun",
    [
      "swiftc",
      "-swift-version",
      "5",
      "e2e/RustSlowReadFixture.swift",
      "-o",
      binary,
    ],
    { cwd: root },
  );
  await writeFile(
    resolve(app, "Contents/Info.plist"),
    `<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>dev.novnski.macos-computer-use.fixture.video-cancel-slow</string><key>CFBundleName</key><string>Slow Recording Fixture</string><key>CFBundleExecutable</key><string>fixture</string><key>CFBundlePackageType</key><string>APPL</string></dict></plist>`,
  );
  signForTests(app);
  const fixture = await launchInBackground(app, [state], async () =>
    existsSync(state)
      ? (JSON.parse(await readFile(state, "utf8")) as { pid: number }).pid
      : undefined,
  );
  try {
    await waitForNativeTarget(client, fixture.pid);
    const receipt = `${state}.slow-read-count`;
    const count = Number(await readFile(receipt, "utf8").catch(() => "0"));
    const cancellation = new AbortController();
    const pending = client
      .callTool(
        {
          name: "mcu_rust_recording_start",
          arguments: {
            app: String(fixture.pid),
            fps: 2,
            max_duration_seconds: 30,
          },
        },
        { timeout: 15_000, signal: cancellation.signal },
      )
      .then(
        () => "unexpected recording response",
        (error: unknown) => String(error),
      );
    await eventually(
      async () =>
        Number(await readFile(receipt, "utf8").catch(() => "0")) > count,
      "recording start did not enter a fresh native AX read",
    );
    cancellation.abort();
    assert.match(await pending, /abort|cancel/i);
    const status = await client.callTool({
      name: "mcu_rust_recording_status",
      arguments: {},
    });
    assert.equal(status.isError, false);
    assert.equal(
      (status.structuredContent as { data: { recordingId: string } }).data
        .recordingId,
      previousId,
      "cancelled preflight does not create or replay a recording",
    );
    return {
      callerOutcome: "aborted_without_result",
      nativeReadReceipt: receipt,
      newestRecordingId: previousId,
    };
  } finally {
    fixture.kill();
    await fixture.exited;
  }
}
