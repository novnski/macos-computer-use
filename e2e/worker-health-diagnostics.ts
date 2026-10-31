// Actual app-owned facts used by the retained worker-health scenarios and artifact.
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { queryWorker } from "../src/native.js";

// biome-ignore lint/suspicious/noExplicitAny: native rows are dynamic E2E assertion inputs.
type Json = any;
export async function verifyAppHealth(
  socket: string,
  dir: string,
  pid: number,
  sleep: (ms: number) => Promise<unknown>,
): Promise<string> {
  // These are app-owned engine facts. A transport that only fabricates a PID cannot pass.
  let initialHealth = await queryWorker("ping", socket, 2000);
  const healthReadyDeadline = Date.now() + 5000;
  while (
    typeof initialHealth.mainQueueHeartbeatAgeMs !== "number" &&
    Date.now() < healthReadyDeadline
  ) {
    await sleep(50);
    initialHealth = await queryWorker("ping", socket, 2000);
  }
  assert.equal(Number(initialHealth.pid), pid);
  assert.ok(Number(initialHealth.processStart) > 0);
  assert.equal(typeof initialHealth.instanceId, "string");
  assert.equal(typeof initialHealth.mainQueueHeartbeatAgeMs, "number");
  assert.ok(Array.isArray(initialHealth.activeRequests));
  assert.equal(typeof initialHealth.actionLockPath, "string");
  const lockFile = String(initialHealth.actionLockPath);
  await writeFile(
    resolve(dir, "health.json"),
    JSON.stringify(initialHealth, null, 2),
  );

  return lockFile;
}

export function assertStalledAppHealth(
  pong: Record<string, unknown>,
  pid: number,
) {
  assert.ok(Number(pong.mainQueueHeartbeatAgeMs) >= 300, JSON.stringify(pong));
  assert.ok(
    (pong.activeRequests as Json[]).some(
      (request) =>
        request.method === "e2e_stall" &&
        request.holdsActionLock &&
        request.mainQueueStallRunning,
    ),
    JSON.stringify(pong),
  );
  assert.equal(Number((pong.actionHolder as Json)?.holderPid), pid);
}
