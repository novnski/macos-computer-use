// Private child of the VM E2E. The parent kills this actual owner after acquisition.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { type Artifact, engineCall } from "./rust-capture-artifacts-support.js";

const [socket, session, pidText] = process.argv.slice(2);
assert.equal(process.env.MACOS_COMPUTER_USE_E2E_VM, "1");
const pid = Number(pidText);
assert.ok(socket && session && Number.isSafeInteger(pid) && pid > 0);
assert.equal(
  (await engineCall(socket, session, { method: "session_connected" }, false))
    .ok,
  true,
);
const captured = await engineCall<{ screenshot: { artifact: Artifact } }>(
  socket,
  session,
  {
    method: "perceive",
    observe: {
      target: { kind: "pid", pid },
      limit: 120,
      maxDepth: 12,
      includeBlockers: false,
      requestWebAccessibility: false,
    },
    includeScreenshot: true,
    captureAuthority: true,
  },
);
assert.ok(captured.ok && captured.data);
const artifact = captured.data.data.screenshot.artifact;
assert.ok(artifact.artifactId);
const lease = await engineCall<{
  kind: string;
  lease: { token: string; path: string };
}>(socket, session, {
  method: "capture_artifact",
  action: "acquire",
  artifactId: artifact.artifactId,
  engineInstanceId: artifact.engineInstanceId,
  leaseId: randomUUID(),
});
assert.ok(lease.ok && lease.data);
console.log(
  JSON.stringify({ pid: process.pid, artifact, lease: lease.data.data.lease }),
);
process.stdin.resume();
await new Promise<void>((resolve) => process.stdin.on("end", resolve));
