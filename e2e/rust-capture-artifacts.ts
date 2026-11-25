// VM-only E2E draft. Preconditions and missing integration seams are in draft/README.md.
// Failure inventory was written before implementation in lane-f/failures-and-e2e.md.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { lstat, readFile, stat, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import {
  type Artifact,
  adapterCheck,
  assertPostActionImageFailure,
  engineCall,
  hash,
  type Lease,
} from "./rust-capture-artifacts-support.js";
import { verifyCaptureOutputConsumers } from "./rust-capture-output-consumers.js";
import { fixtureSessions } from "./rust-fixture-sessions.js";
import { data, eventually, setup } from "./rust-system-lifecycle-helpers.js";

const expected = 15;
const lab = await setup({ suite: "rust-capture-artifacts", expected });
const sessions = fixtureSessions(lab);
const owner = "capture-artifact-owner";
const other = "capture-artifact-other";
const passed: string[] = [];
const evidence: unknown[] = [];
let failure: unknown;
let cleanupFailure: unknown;

const pass = (name: string, result: unknown = {}) => {
  passed.push(name);
  evidence.push({ name, result });
  console.log(`PASS ${name}`);
};
const diagnostic = async (
  action: string,
  args: Record<string, unknown> = {},
) => {
  const reply = await engineCall<Record<string, number>>(lab.socket, owner, {
    method: "diagnostic",
    operation: "capture_artifacts",
    command: { action, ...args },
  });
  assert.equal(reply.ok, true, JSON.stringify(reply.error));
  assert.ok(reply.data);
  return reply.data.data;
};
const acquire = async (
  artifact: Artifact,
  session = owner,
  leaseId = randomUUID(),
) => {
  const reply = await engineCall<{ kind: string; lease: Lease }>(
    lab.socket,
    session,
    {
      method: "capture_artifact",
      action: "acquire",
      engineInstanceId: artifact.engineInstanceId,
      artifactId: artifact.artifactId,
      leaseId,
    },
  );
  return { ...reply, data: reply.data?.data.lease };
};
const release = async (token: string) => {
  const reply = await engineCall(lab.socket, owner, {
    method: "capture_artifact",
    action: "release",
    token,
  });
  assert.equal(reply.ok, true, JSON.stringify(reply.error));
};

try {
  await sessions.open([owner, other]);
  const health = await engineCall<{ captureArtifactV1: boolean }>(
    lab.socket,
    owner,
    { method: "health" },
    false,
  );
  assert.equal(health.ok, true, JSON.stringify(health.error));
  assert.equal(health.data?.data.captureArtifactV1, true);
  const denied = await engineCall(
    lab.socket,
    owner,
    {
      method: "diagnostic",
      operation: "nonfinite",
    },
    false,
  );
  assert.equal(denied.ok, false);
  assert.equal(denied.error?.code, "diagnostic_not_allowed");
  pass("health explicitly advertises artifact transport");
  const launch = data<{ observationId: string }>(
    await lab.call(
      { method: "system_read", kind: "launch", bundlePath: lab.bundlePath },
      owner,
    ),
  );
  const started = data<{ app: { pid: number } }>(
    await lab.call(
      {
        method: "system_action",
        observationId: launch.observationId,
        action: "start",
      },
      owner,
    ),
  );
  assert.ok(started.app.pid > 0);
  const app = String(started.app.pid);
  await eventually(
    lab.readFixture,
    (state) => state.pid === started.app.pid,
    "fixture launched",
  );
  const captureRequest = {
    method: "perceive",
    observe: {
      target: { kind: "pid", pid: started.app.pid },
      limit: 120,
      maxDepth: 12,
      includeBlockers: false,
      requestWebAccessibility: false,
    },
    image: { format: "png" },
    includeScreenshot: true,
    captureAuthority: true,
    allowMissingScreenshot: false,
  };
  const capture = async () => {
    const reply = await engineCall<{
      screenshot: { artifact: Artifact; data?: unknown };
    }>(lab.socket, owner, captureRequest);
    assert.equal(reply.ok, true, JSON.stringify(reply.error));
    assert.ok(reply.data);
    const image = reply.data.data.screenshot;
    assert.ok(
      image.artifact?.artifactId,
      "negotiated native reply contains an artifact",
    );
    assert.ok(
      image.data === undefined ||
        (Array.isArray(image.data) && image.data.length === 0),
    );
    return image.artifact;
  };

  for (const format of ["png", "jpeg"] as const) {
    const directory = resolve(lab.artifact, `adapters-${format}`);
    const { report: result, inspection } = await adapterCheck(
      resolve(lab.root, "dist/mcu-server"),
      lab.socket,
      app,
      format,
      directory,
      async (result) => {
        assert.equal(
          result.captures,
          1,
          "inline and file output come from one native capture",
        );
        assert.equal(
          dirname(dirname(result.file.path)),
          resolve(directory, "images"),
        );
        const fileStat = await lstat(result.file.path);
        assert.ok(fileStat.isFile() && fileStat.uid === process.getuid?.());
        assert.equal(fileStat.mode & 0o777, 0o600);
        const inline = Buffer.from(result.inline.data, "base64");
        const file = await readFile(result.file.path);
        assert.equal(hash(inline), result.artifact.sha256);
        assert.equal(hash(file), result.artifact.sha256);
        assert.equal(result.file.bytes, result.artifact.byteLength);
        assert.equal(file.length, result.artifact.byteLength);
        assert.equal(inline.length, result.artifact.byteLength);
        assert.equal(result.inline.mimeType, `image/${format}`);
        assert.equal(result.file.mimeType, result.inline.mimeType);
        assert.equal(result.artifact.mimeType, result.inline.mimeType);
        assert.equal(result.file.expiresInSeconds, 1800);
        assert.equal(
          (await stat(dirname(result.file.path))).mode & 0o777,
          0o700,
        );
        const decodedPath = resolve(lab.artifact, `decoded-${format}.png`);
        execFileSync(
          "/usr/bin/sips",
          ["-s", "format", "png", result.file.path, "--out", decodedPath],
          { stdio: "pipe", timeout: 7_000 },
        );
        const decoded = await readFile(decodedPath);
        assert.equal(decoded.readUInt32BE(16), result.artifact.pixelWidth);
        assert.equal(decoded.readUInt32BE(20), result.artifact.pixelHeight);
        assert.equal(result.conversions.internalBase64Encode, 0);
        assert.equal(result.conversions.internalBase64Decode, 0);
        assert.deepEqual(result.witnesses, {
          receiptReplayRefused: true,
          bareFileRefused: true,
          shiftedSourceRefused: true,
          modifiedFileRefused: true,
        });
        assert.deepEqual(result.outputLifecycle, {
          twoImageOrdinalsPreserved: true,
          failedFirstCopyRemoved: true,
          receiptCapCopyRemoved: true,
          substitutedFilePreserved: true,
          latePrivateCopyRemoved: true,
          completedPublicFileRetained: true,
        });
        assert.equal(result.fileGrowth.rejected, true);
        assert.equal(result.fileGrowth.readBytes, result.fileGrowth.limit);
        const inspected = await lstat(result.file.path);
        assert.equal(inspected.dev, fileStat.dev);
        assert.equal(inspected.ino, fileStat.ino);
        assert.equal(inspected.uid, fileStat.uid);
        return {
          hashes: { inline: hash(inline), file: hash(file) },
          witnesses: result.witnesses,
          outputLifecycle: result.outputLifecycle,
          fileGrowth: result.fileGrowth,
          fileIdentity: {
            device: fileStat.dev,
            inode: fileStat.ino,
            uid: fileStat.uid,
          },
        };
      },
    );
    await assert.rejects(lstat(result.file.path), { code: "ENOENT" });
    pass(`same ${format} artifact through native inline and file output`, {
      artifact: result.artifact,
      file: result.file,
      ...inspection,
      removedAfterExit: true,
    });
  }

  const first = await capture();
  const foreign = await acquire(first, other);
  assert.equal(foreign.ok, false);
  assert.equal(foreign.error?.code, "capture_artifact_unavailable");
  const wrongInstance = await acquire({
    ...first,
    engineInstanceId: "restarted-instance",
  });
  assert.equal(wrongInstance.ok, false);
  pass("owner and engine instance isolate artifact reads");

  const cancelledLease = randomUUID();
  await release(cancelledLease);
  const delayed = await acquire(first, owner, cancelledLease);
  assert.equal(delayed.ok, false);
  assert.equal(delayed.error?.code, "capture_artifact_unavailable");
  assert.equal((await diagnostic("status")).activeReads, 0);
  pass("cleanup arriving before acquisition cannot leave a late reader pinned");

  const held = await acquire(first);
  assert.equal(held.ok, true, JSON.stringify(held.error));
  assert.ok(held.data);
  const heldLease = held.data;
  try {
    await diagnostic("expire", { artifactId: first.artifactId });
    assert.equal((await acquire(first)).ok, false);
    assert.equal(hash(await readFile(heldLease.path)), first.sha256);
    const status = await diagnostic("status");
    assert.ok(status.activeReads >= 1);
    assert.ok(status.storedBytes >= first.byteLength);
  } finally {
    await release(heldLease.token);
  }
  await eventually(
    async () =>
      readFile(heldLease.path).then(
        () => false,
        (error: NodeJS.ErrnoException) => error.code === "ENOENT",
      ),
    Boolean,
    "expired file is unlinked after the reader releases",
  );
  pass("expiry pins an active read and unlinks after release");

  const privateImage = await capture();
  await diagnostic("set_excluded", { key: lab.bundleId, excluded: true });
  try {
    const stalePolicy = await acquire(privateImage);
    assert.equal(stalePolicy.ok, false);
    assert.equal(stalePolicy.error?.code, "capture_artifact_unavailable");
  } finally {
    await diagnostic("set_excluded", { key: lab.bundleId, excluded: false });
  }
  pass("privacy revision invalidates a prior artifact");

  await diagnostic("expire");
  await eventually(
    () => diagnostic("status"),
    (status) => status.images === 0,
    "expired artifacts are reclaimed before rollback test",
  );
  const beforeFailure = await diagnostic("status");
  await diagnostic("fail_next_publish");
  const failed = await engineCall(lab.socket, owner, captureRequest);
  assert.equal(failed.ok, false);
  const afterFailure = await eventually(
    () => diagnostic("status"),
    (status) => status.images === beforeFailure.images,
    "failed write is reclaimed",
  );
  assert.equal(afterFailure.images, beforeFailure.images);
  assert.equal(afterFailure.storedBytes, beforeFailure.storedBytes);
  pass("failed publication removes partial storage and refunds capacity");

  const legacy = await engineCall<{
    screenshot: { artifact?: Artifact; data: unknown };
  }>(lab.socket, owner, captureRequest, false);
  assert.equal(legacy.ok, true, JSON.stringify(legacy.error));
  assert.ok(legacy.data);
  assert.equal(legacy.data.data.screenshot.artifact, undefined);
  assert.ok(Array.isArray(legacy.data.data.screenshot.data));
  pass("absent negotiation preserves legacy integer-array reply");

  pass(
    "image failure preserves one dispatched action",
    await assertPostActionImageFailure(lab, app),
  );

  const visible = await lab.command("visible-increment");
  assert.ok("compatibilityText" in visible && "compatibilityClicks" in visible);
  assert.equal(
    visible.compatibilityText,
    `C2 clicks: ${visible.compatibilityClicks}`,
  );
  const windowId = visible.windows.find(
    (window) => window.title === "lifecycle-private-title-935721",
  )?.windowId;
  assert.ok(windowId);
  pass(
    "public action and batch images preserve ordering and effects",
    await verifyCaptureOutputConsumers(lab, app, windowId),
  );

  const authority = await engineCall<{
    observation: {
      observationId: string;
      elements: {
        id: string;
        identifier?: string;
        role?: string;
        actions: string[];
      }[];
    };
    screenshot: { artifact: Artifact };
  }>(lab.socket, owner, {
    ...captureRequest,
    captureAuthority: false,
    windowId,
  });
  assert.equal(authority.ok, true, JSON.stringify(authority.error));
  assert.ok(authority.data);
  const observed = authority.data.data.observation;
  const authorityArtifact = authority.data.data.screenshot.artifact;
  const candidates = observed.elements.filter(
    (element) => element.identifier === "compat.increment",
  );
  const buttons = candidates.filter(
    (element) =>
      element.role === "AXButton" && element.actions.includes("AXPress"),
  );
  const selectorEvidence = candidates.map(({ id, role, actions }) => ({
    id,
    role,
    actions,
  }));
  evidence.push({
    name: "authority button candidates",
    result: selectorEvidence,
  });
  assert.equal(buttons.length, 1, JSON.stringify(selectorEvidence));
  const [increment] = buttons;
  const published = await engineCall(lab.socket, owner, {
    method: "observation_published",
    observationId: observed.observationId,
    captureId: authorityArtifact.captureId,
  });
  assert.equal(published.ok, true, JSON.stringify(published.error));
  const clicks = async () => {
    const state = await lab.readFixture();
    assert.ok("compatibilityClicks" in state);
    return Number(state.compatibilityClicks);
  };
  const beforeClick = await clicks();
  const press = {
    method: "press",
    observationId: observed.observationId,
    elementId: increment.id,
  };
  const acted = await engineCall(lab.socket, owner, press);
  assert.equal(acted.ok, true, JSON.stringify(acted.error));
  await eventually(
    clicks,
    (count) => count === beforeClick + 1,
    "the authority test dispatched one click",
  );
  const reread = await acquire(authorityArtifact);
  assert.equal(reread.ok, true, JSON.stringify(reread.error));
  assert.ok(reread.data);
  try {
    assert.equal(
      hash(await readFile(reread.data.path)),
      authorityArtifact.sha256,
    );
  } finally {
    await release(reread.data.token);
  }
  const consumed = await engineCall(lab.socket, owner, press);
  assert.equal(consumed.ok, false);
  assert.equal(consumed.error?.code, "stale_observation");
  await Bun.sleep(300);
  assert.equal(await clicks(), beforeClick + 1);
  pass("artifact access leaves consumed observation authority consumed", {
    artifactId: authorityArtifact.artifactId,
    beforeClicks: beforeClick,
    afterClicks: await clicks(),
    refusedCode: consumed.error?.code,
  });

  for (const mode of ["privacy", "stop"] as const) {
    await diagnostic("expire");
    await eventually(
      () => diagnostic("status"),
      (status) => status.images === 0,
      `${mode} concurrency starts without retained files`,
    );
    await diagnostic("hold_next_publish");
    const publishing = engineCall(lab.socket, owner, captureRequest);
    try {
      const heldStatus = await eventually(
        () => diagnostic("status"),
        (status) => status.heldWriters === 1,
        "real native publication reached its private barrier",
      );
      const started = performance.now();
      if (mode === "privacy") {
        await diagnostic("set_excluded", { key: lab.bundleId, excluded: true });
      } else {
        await lab.operatorCommand({ action: "stop_all" });
      }
      const revocationMs = performance.now() - started;
      assert.ok(
        revocationMs < 1000,
        `${mode} revocation cannot wait behind the held writer`,
      );
      if (mode === "stop") await lab.operatorCommand({ action: "resume" });
      assert.equal((await diagnostic("status")).heldWriters, 1);
      await diagnostic("release_publish");
      const revoked = await publishing;
      assert.equal(
        revoked.ok,
        false,
        `${mode} revoked the in-flight publication`,
      );
      assert.equal(revoked.data, undefined);
      await eventually(
        () => diagnostic("status"),
        (status) => status.writingImages === 0 && status.images === 0,
        `${mode} writer cleaned its unpublished bytes`,
      );
      pass(`${mode} completes while native artifact publication is held`, {
        heldStatus,
        revocationMs,
        refusal: revoked.error,
      });
    } finally {
      if (mode === "privacy")
        await diagnostic("set_excluded", {
          key: lab.bundleId,
          excluded: false,
        });
      else await lab.operatorCommand({ action: "resume" });
      await diagnostic("release_publish");
      await publishing.catch(() => undefined);
    }
  }

  await diagnostic("expire");
  await eventually(
    () => diagnostic("status"),
    (status) => status.images === 0,
    "quota case starts after cleanup",
  );
  for (let index = 0; index < 50; index++) await capture();
  const overflow = await engineCall(lab.socket, owner, captureRequest);
  assert.equal(overflow.ok, false);
  assert.equal(overflow.error?.code, "capture_artifact_capacity");
  const full = await diagnostic("status");
  assert.equal(full.images, 50);
  assert.ok(full.storedBytes <= 64 * 1024 * 1024);
  pass("session count and byte high-water marks stay bounded", full);
} catch (error) {
  failure = error;
} finally {
  try {
    await sessions.close();
  } catch (error) {
    cleanupFailure = error;
  }
  try {
    await lab.close();
  } catch (error) {
    cleanupFailure = cleanupFailure ?? error;
  }
  await writeFile(
    resolve(lab.artifact, "summary.json"),
    JSON.stringify(
      {
        ok:
          failure === undefined &&
          cleanupFailure === undefined &&
          passed.length === expected,
        expected,
        passed,
        evidence,
        error: failure === undefined ? null : String(failure),
        cleanupError:
          cleanupFailure === undefined ? null : String(cleanupFailure),
      },
      null,
      2,
    ),
  );
}
if (failure) throw failure;
if (cleanupFailure) throw cleanupFailure;
assert.equal(passed.length, expected);
