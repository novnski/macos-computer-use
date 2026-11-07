// Real app process + shipped engine socket. setup() enforces the VM boundary.
// Failure inventory: docs/research-map/evidence/engine-lifecycle-failure-modes.txt.
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { createReadStream, existsSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { appBinary } from "./rust-environment.js";
import {
  data,
  eventually,
  refused,
  setup,
} from "./rust-system-lifecycle-helpers.js";

type Status = {
  pid: number;
  buildId: string;
  sourceBuildId?: string;
  instanceId: string;
  busy: boolean;
  activeRequests: number;
  activeSessions: number;
  pendingCaptureConfirmation: boolean;
  stopping: boolean;
  accepted: boolean;
};

const lab = await setup();
const evidence: Record<string, unknown> = {};
const session = `lifecycle-${randomUUID()}`;
let connected = false;
let stopped = false;
let failure: unknown;
let cleanupFailure: unknown;
const status = async () =>
  data<Status>(
    await lab.call(
      { method: "lifecycle", action: "status" },
      "installer-status",
    ),
  );
const shutdown = (instanceId: string) =>
  lab.call(
    {
      method: "lifecycle",
      action: "shutdown_if_idle",
      expectedInstanceId: instanceId,
    },
    "installer-shutdown",
  );

try {
  const first = await eventually(
    status,
    (value) => !value.busy && !value.stopping,
    "engine startup ownership recovery settles before idle shutdown tests",
  );
  assert.match(
    first.instanceId,
    /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
  );
  assert.match(first.buildId, /^[0-9a-f]{64}$/);
  assert(first.pid > 0);
  assert.equal(first.activeRequests, 0);
  assert.equal(first.activeSessions, 0);
  assert.equal(first.accepted, false);
  assert.equal(first.stopping, false);
  assert.equal(first.pendingCaptureConfirmation, false);
  assert.equal(first.busy, false);
  const digest = createHash("sha256");
  for await (const chunk of createReadStream(appBinary(lab.root)))
    digest.update(chunk);
  const executableSha256 = digest.digest("hex");
  assert.equal(
    first.buildId,
    executableSha256,
    "runtime identifies actual streamed executable bytes",
  );
  const repeated = await status();
  assert.deepEqual(
    repeated,
    first,
    "status reads neither enter admission nor create a connected session",
  );
  evidence.identity = { first, repeated, executableSha256 };

  const missing = await lab.call({
    method: "lifecycle",
    action: "shutdown_if_idle",
  });
  refused(missing, "invalid_engine_frame");
  const malformed = await lab.call({
    method: "lifecycle",
    action: "shutdown_if_idle",
    expectedInstanceId: "another-process",
  });
  refused(malformed, "invalid_engine_frame");
  const mismatch = await shutdown(randomUUID());
  refused(mismatch, "lifecycle_instance_mismatch");
  assert.deepEqual(
    await status(),
    first,
    "identity failures preserve admission",
  );
  evidence.identityRefusals = { missing, malformed, mismatch };

  const registration = await lab.call({ method: "session_connected" }, session);
  assert.equal(registration.ok, true);
  connected = true;
  // Registration is idempotent for one live owner, without double counting.
  assert.equal(
    (await lab.call({ method: "session_connected" }, session)).ok,
    true,
  );
  const live = await status();
  assert.equal(live.activeSessions, 1);
  assert.equal(live.activeRequests, 0);
  assert.equal(live.busy, true);
  const denied = data<Status>(await shutdown(first.instanceId));
  assert.equal(denied.accepted, false);
  assert.equal(denied.stopping, false);
  assert.equal(denied.activeSessions, 1);
  assert.equal(denied.busy, true);
  const ended = await lab.call(
    { method: "turn_ended", session_id: session },
    session,
  );
  assert.equal(ended.ok, true);
  assert.equal(
    (await status()).activeSessions,
    1,
    "ending a turn does not drop MCP/browser ownership",
  );
  evidence.connectedOwner = { registration, live, denied, ended };

  assert.equal(
    (await lab.call({ method: "session_disconnected" }, session)).ok,
    true,
  );
  connected = false;
  const idle = await eventually(
    status,
    (value) => value.activeSessions === 0 && !value.busy,
    "disconnect ownership remains until actual cleanup acknowledges",
  );
  assert.equal(idle.activeSessions, 0);
  assert.equal(idle.busy, false);
  evidence.afterDisconnect = idle;

  const accepted = data<Status>(await shutdown(first.instanceId));
  assert.equal(accepted.accepted, true);
  assert.equal(accepted.stopping, true);
  assert.equal(accepted.activeRequests, 0);
  assert.equal(accepted.activeSessions, 0);
  assert.equal(accepted.busy, false);
  assert.equal(accepted.instanceId, first.instanceId);
  assert.equal(accepted.buildId, executableSha256);
  // The complete accepted frame is received before the app observes readiness and exits.
  await eventually(
    async () => !existsSync(resolve(lab.privateDirectory, "engine.sock")),
    Boolean,
    "accepted lifecycle response drains before app exit removes its socket",
  );
  stopped = true;
  evidence.accepted = accepted;
} catch (error) {
  failure = error;
} finally {
  if (connected && !stopped) {
    try {
      assert.equal(
        (await lab.call({ method: "session_disconnected" }, session)).ok,
        true,
      );
    } catch (error) {
      cleanupFailure = error;
    }
  }
  try {
    await lab.close();
  } catch (error) {
    cleanupFailure = error;
  }
  await writeFile(
    resolve(lab.artifact, "engine-lifecycle-evidence.json"),
    JSON.stringify(
      {
        suite: "rust-engine-lifecycle",
        ok: !failure && !cleanupFailure,
        evidence,
        error: failure ? String(failure) : null,
        cleanupError: cleanupFailure ? String(cleanupFailure) : null,
        transport: "production engine socket",
        nativeProcess: true,
        additionalRequiredCoverage: [
          "recording/Vision/SCK liveness",
          "pending confirmation",
          "teach/workflow ownership",
          "AgentDesk ownership",
          "isolated browser cleanup",
          "concurrent request admission",
        ],
      },
      null,
      2,
    ),
  );
}
if (failure) throw failure;
if (cleanupFailure) throw cleanupFailure;
console.log(
  `PASS rust-engine-lifecycle; artifact ${lab.artifact}/engine-lifecycle-evidence.json`,
);
