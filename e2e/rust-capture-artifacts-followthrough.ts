import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFile, rename, symlink, unlink, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import {
  assertOutputArtifacts,
  captureWire,
  publicCaptureClient,
  publicData,
  verifyCaptureReset,
} from "./rust-capture-artifact-wire.js";
import {
  type Artifact,
  engineCall,
  type Lease,
} from "./rust-capture-artifacts-support.js";
import { buildCaptureFixture } from "./rust-capture-fixture.js";
import {
  type CaptureFixture,
  waitForEngineCaptureWindow,
} from "./rust-capture-readiness.js";
import { fixtureSessions } from "./rust-fixture-sessions.js";
import { resultText } from "./rust-js-connection.js";
import { data, eventually, setup } from "./rust-system-lifecycle-helpers.js";
import { socketPath } from "./socket-dir.js";

type Status = {
  images: number;
  storedBytes: number;
  activeReads: number;
  heldWriters: number;
  policyReaderHeld: boolean;
  captureResultHeld: boolean;
};
type NativeImage = Artifact & {
  sourceBindings: {
    identity: { pid: number; startSeconds: number; startMicroseconds: number };
    app: { pid: number };
  }[];
};
const expected = 13;
const lab = await setup({
  suite: "rust-capture-artifacts-followthrough",
  expected,
});
const sessions = fixtureSessions(lab);
const owner = "capture-followthrough-owner";
const extras: CaptureFixture[] = [];
const closers: (() => Promise<void>)[] = [];
const children: ReturnType<typeof spawn>[] = [];
const evidence: unknown[] = [];
const passed: string[] = [];
let failure: unknown;
let cleanupFailure: unknown;
const pass = (name: string, result: unknown) => {
  passed.push(name);
  evidence.push({ name, result });
  console.log(`PASS ${name}`);
};
const diagnostic = async (
  action: string,
  args: Record<string, unknown> = {},
) => {
  const reply = await engineCall<Status>(lab.socket, owner, {
    method: "diagnostic",
    operation: "capture_artifacts",
    command: { action, ...args },
  });
  assert.ok(reply.ok && reply.data, JSON.stringify(reply.error));
  return reply.data.data;
};
const acquire = (artifact: Artifact) =>
  engineCall<{ kind: string; lease: Lease }>(lab.socket, owner, {
    method: "capture_artifact",
    action: "acquire",
    artifactId: artifact.artifactId,
    engineInstanceId: artifact.engineInstanceId,
    leaseId: randomUUID(),
  });
const release = async (token: string) => {
  assert.equal(
    (
      await engineCall(lab.socket, owner, {
        method: "capture_artifact",
        action: "release",
        token,
      })
    ).ok,
    true,
  );
};

try {
  await sessions.open([owner]);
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
  const pid = started.app.pid;
  await eventually(
    lab.readFixture,
    (state) => state.pid === pid,
    "native fixture launched",
  );
  const request = (target = pid) => ({
    method: "perceive",
    observe: {
      target: { kind: "pid", pid: target },
      limit: 120,
      maxDepth: 12,
      includeBlockers: false,
      requestWebAccessibility: false,
    },
    includeScreenshot: true,
    captureAuthority: true,
    image: { format: "png", maxLongEdge: 8192, maxPixels: 4000000 },
  });
  const capture = async (target = pid, session = owner) => {
    const reply = await engineCall<{ screenshot: { artifact: NativeImage } }>(
      lab.socket,
      session,
      request(target),
    );
    assert.ok(reply.ok && reply.data, JSON.stringify(reply.error));
    return reply.data.data.screenshot.artifact;
  };
  const clear = async () => {
    await diagnostic("expire");
    await eventually(
      () => diagnostic("status"),
      (s) => s.images === 0,
      "prior artifacts reclaimed",
    );
  };

  const original = await capture();
  await diagnostic("hold_next_policy_read");
  const delayed = engineCall(lab.socket, owner, {
    method: "diagnostic",
    operation: "capture_artifacts",
    command: { action: "probe_policy" },
  });
  try {
    await eventually(
      () => diagnostic("status"),
      (s) => s.policyReaderHeld,
      "real policy snapshot is held",
    );
    await diagnostic("set_excluded", { key: lab.bundleId, excluded: true });
    await diagnostic("release_policy_read");
    const result = await delayed;
    assert.equal(result.ok, false);
    assert.equal(result.error?.code, "capture_policy_changed");
    assert.equal((await acquire(original)).ok, false);
    pass("delayed policy snapshot cannot overwrite newer invalidation", {
      artifactId: original.artifactId,
      error: result.error,
    });
  } finally {
    await diagnostic("release_policy_read");
    await diagnostic("set_excluded", { key: lab.bundleId, excluded: false });
    await delayed.catch(() => undefined);
  }

  await diagnostic("hold_after_capture");
  const oldAdmission = engineCall(lab.socket, owner, request());
  try {
    await eventually(
      () => diagnostic("status"),
      (s) => s.captureResultHeld,
      "actual captured bytes are held before publication",
    );
    await diagnostic("set_excluded", { key: lab.bundleId, excluded: true });
    await diagnostic("set_excluded", { key: lab.bundleId, excluded: false });
    await diagnostic("release_after_capture");
    const result = await oldAdmission;
    assert.equal(result.ok, false);
    assert.equal(result.error?.code, "capture_policy_changed");
    pass(
      "restored policy cannot relabel bytes from an earlier admission",
      result.error,
    );
  } finally {
    await diagnostic("release_after_capture");
    await oldAdmission.catch(() => undefined);
  }

  const bound = await capture();
  assert.equal(bound.sourceBindings.length, 1);
  assert.equal(bound.sourceBindings[0].identity.pid, pid);
  assert.ok(bound.sourceBindings[0].identity.startSeconds > 0);
  pass("native capture records kernel process birth", bound.sourceBindings);

  const enabled = await lab.command("visible-increment");
  const windowId = enabled.windows.find(
    (row) => row.title === "lifecycle-private-title-935721",
  )?.windowId;
  assert.ok(windowId);
  const count = async () => {
    const state = await lab.readFixture();
    assert.ok(
      "compatibilityClicks" in state &&
        typeof state.compatibilityClicks === "number",
    );
    return state.compatibilityClicks;
  };
  assert.ok("compatibilityText" in enabled);
  assert.equal(enabled.compatibilityText, `C2 clicks: ${await count()}`);
  for (const mode of ["inline", "file"] as const) {
    const relay = await captureWire(
      socketPath(`capture-follow-${mode}.sock`),
      lab.socket,
    );
    closers.push(relay.close);
    const connected = await publicCaptureClient(
      lab.root,
      socketPath(`capture-follow-${mode}.sock`),
      `capture-public-${mode}`,
      mode,
    );
    closers.push(connected.close);
    const call = (name: string, args: Record<string, unknown>) =>
      connected.client.callTool({ name, arguments: args }, { timeout: 65000 });
    const clickOnce = async (name: string, args: Record<string, unknown>) => {
      const before = await count();
      let result: Awaited<ReturnType<typeof call>> | undefined;
      try {
        result = await call(name, args);
        if (!result.isError) {
          await eventually(
            count,
            (after) => after === before + 1,
            `${name} clicked exactly once`,
          );
          await Bun.sleep(250);
          assert.equal(
            await count(),
            before + 1,
            `${name} did not repeat input`,
          );
        }
        return result;
      } finally {
        evidence.push({
          mode,
          operation: name,
          before,
          after: await count().catch(String),
          error: result?.isError
            ? resultText(result).slice(0, 4096)
            : undefined,
        });
      }
    };
    const observe = async () => {
      const reply = publicData(
        await call("macos_observe", {
          app: String(pid),
          format: "json",
          limit: 500,
          windowId,
        }),
      );
      assert.equal(reply.ok, true);
      const found = reply.data as {
        observationId: string;
        elements: { elementId: string; title?: string; identifier?: string }[];
      };
      const button = found.elements.find(
        (row) => row.title === "Compatibility Increment",
      );
      assert.ok(button?.elementId);
      return {
        observationId: found.observationId,
        elementId: button.elementId,
      };
    };
    let look = await observe();
    const clicked = await clickOnce("macos_click", {
      app: String(pid),
      ...look,
      includeScreenshot: true,
    });
    assert.notEqual(clicked.isError, true, resultText(clicked));
    assert.equal(
      (publicData(clicked).data as { dispatched: boolean }).dispatched,
      true,
    );
    const actionImages = relay.exchanges
      .filter((r) => r.method === "action_contract")
      .at(-1)?.artifacts;
    assert.ok(actionImages?.length === 1);
    await assertOutputArtifacts(clicked, actionImages);
    look = await observe();
    const batch = await clickOnce("macos_batch", {
      app: String(pid),
      observationId: look.observationId,
      windowId,
      steps: [
        { type: "capture", windowId },
        { type: "click", elementId: look.elementId },
        { type: "capture", windowId },
      ],
      finalCapture: true,
    });
    assert.notEqual(batch.isError, true, resultText(batch));
    const batchData = publicData(batch).data as {
      status: string;
      steps: { status: string }[];
    };
    assert.equal(batchData.status, "completed");
    assert.deepEqual(
      batchData.steps.map((step) => step.status),
      ["captured", "dispatched", "captured"],
    );
    const batchImages = relay.exchanges
      .filter((r) => r.method === "native_batch")
      .at(-1)?.artifacts;
    assert.ok(batchImages?.length === 3);
    await assertOutputArtifacts(batch, batchImages);
    const shot = await call("macos_screenshot", {
      app: String(pid),
      format: "png",
      windowId,
    });
    assert.notEqual(shot.isError, true, resultText(shot));
    const source = relay.exchanges.filter((r) => r.method === "perceive").at(-1)
      ?.artifacts[0];
    assert.ok(source);
    const zoomed = await call("macos_zoom", {
      imageRegion: { x: 20, y: 20, width: 100, height: 100 },
      maxLongEdge: 64,
      format: "png",
    });
    assert.notEqual(zoomed.isError, true, resultText(zoomed));
    const zoom = relay.exchanges.filter((r) => r.method === "zoom").at(-1)
      ?.artifacts[0];
    assert.ok(zoom);
    assert.equal(zoom.captureId, source.captureId);
    assert.notEqual(zoom.artifactId, source.artifactId);
    await assertOutputArtifacts(zoomed, [zoom]);
    pass(`${mode} action, batch/final and zoom preserve descriptor bytes`, {
      actionImages,
      batchImages,
      zoom,
    });
    await connected.close();
    await relay.close();
    closers.splice(closers.length - 2, 2);
  }

  const noise = await buildCaptureFixture(
    lab.root,
    lab.privateDirectory,
    extras,
    "Capture Artifact Noise",
    "dev.novnski.mcu.capture-artifact-noise",
    resolve(lab.root, "e2e/CaptureArtifactNoiseFixture.swift"),
  );
  const noisePid = noise.process.pid;
  await waitForEngineCaptureWindow(
    lab,
    owner,
    noise,
    "Capture Artifact Byte Budget Fixture",
  );
  const topology = data<{ displays: { displayId: number }[] }>(
    await lab.call({ method: "system_read", kind: "topology" }, owner),
  );
  const displayed = await engineCall<{ artifact: NativeImage }>(
    lab.socket,
    owner,
    {
      method: "perceive_display",
      capture: {
        displayId: topology.displays[0].displayId,
        apps: [String(pid), String(noisePid)],
      },
      image: { format: "png" },
    },
  );
  assert.ok(displayed.ok && displayed.data);
  const display = displayed.data.data.artifact;
  assert.deepEqual(
    new Set(display.sourceBindings.map((s) => s.identity.pid)),
    new Set([pid, noisePid]),
  );
  await diagnostic("set_excluded", { key: noise.bundle, excluded: true });
  try {
    assert.equal((await acquire(display)).ok, false);
  } finally {
    await diagnostic("set_excluded", { key: noise.bundle, excluded: false });
  }
  pass("display privacy binds every drawn process", display.sourceBindings);

  await clear();
  let next: Artifact = await capture(noisePid);
  assert.ok(
    next.byteLength > (64 * 1024 * 1024) / 50,
    "real noisy pixels reach the byte budget before count budget",
  );
  let completed = 1;
  for (;;) {
    const reply = await engineCall<{ screenshot: { artifact: Artifact } }>(
      lab.socket,
      owner,
      request(noisePid),
    );
    if (!reply.ok) {
      assert.equal(reply.error?.code, "capture_artifact_capacity");
      break;
    }
    assert.ok(reply.data);
    next = reply.data.data.screenshot.artifact;
    completed++;
    assert.ok(completed < 50);
  }
  const saturated = await diagnostic("status");
  assert.ok(saturated.storedBytes <= 64 * 1024 * 1024);
  assert.ok(saturated.storedBytes + next.byteLength > 64 * 1024 * 1024);
  pass("real native image bytes saturate the session byte ceiling", {
    completed,
    saturated,
  });

  await clear();
  const sample = await capture(noisePid);
  const concurrentOwners = Array.from(
    { length: 5 },
    (_, i) => `capture-concurrent-${i}`,
  );
  await sessions.open(concurrentOwners);
  const fillBytes = [sample.byteLength, 0];
  while (
    (await diagnostic("status")).storedBytes + sample.byteLength * 2 <
    128 * 1024 * 1024
  ) {
    const index = fillBytes[0] <= fillBytes[1] ? 0 : 1;
    const filled = await capture(
      noisePid,
      index === 0 ? owner : concurrentOwners[0],
    );
    fillBytes[index] += filled.byteLength;
  }
  const concurrent = await Promise.all(
    concurrentOwners
      .slice(1)
      .map((session) => engineCall(lab.socket, session, request(noisePid))),
  );
  assert.ok(
    concurrent.some(
      (reply) => reply.error?.code === "capture_artifact_capacity",
    ),
  );
  const reserved = await diagnostic("status");
  assert.ok(
    reserved.storedBytes <= 128 * 1024 * 1024 && reserved.images <= 128,
  );
  pass("concurrent captures cannot over-reserve storage", {
    ok: concurrent.map((r) => r.ok),
    reserved,
  });
  for (const session of concurrentOwners) {
    assert.equal(
      (
        await engineCall(lab.socket, session, {
          method: "diagnostic",
          operation: "capture_artifacts",
          command: { action: "expire" },
        })
      ).ok,
      true,
    );
  }
  await clear();
  const exitedSource = await capture(noisePid);
  noise.process.kill();
  extras.splice(extras.indexOf(noise), 1);
  await eventually(
    async () => {
      const result = await acquire(exitedSource);
      if (result.ok && result.data) await release(result.data.data.lease.token);
      return !result.ok;
    },
    Boolean,
    "terminated source process cannot satisfy its captured birth identity",
  );
  pass(
    "source process exit invalidates retained capture bytes",
    exitedSource.sourceBindings,
  );

  await clear();
  const immutable = await capture();
  const opened = await acquire(immutable);
  assert.ok(opened.ok && opened.data);
  const lease = opened.data.data.lease;
  await release(lease.token);
  const backup = resolve(dirname(lease.path), `${randomUUID()}.capture`);
  await rename(lease.path, backup);
  try {
    await symlink(backup, lease.path);
    assert.equal((await acquire(immutable)).ok, false);
    await unlink(lease.path);
    await writeFile(lease.path, await readFile(backup), { mode: 0o600 });
    assert.equal((await acquire(immutable)).ok, false);
  } finally {
    await unlink(lease.path).catch(() => {});
    await rename(backup, lease.path);
  }
  pass("symlink and inode substitution are refused", {
    artifactId: immutable.artifactId,
  });

  await clear();
  const childSession = `capture-child-${randomUUID()}`;
  const child = spawn(
    process.execPath,
    [
      resolve(lab.root, "e2e/rust-capture-artifact-owner.ts"),
      lab.socket,
      childSession,
      String(pid),
    ],
    {
      env: process.env,
      stdio: ["pipe", "pipe", "pipe"],
    },
  );
  children.push(child);
  const childReceipt = await new Promise<{
    pid: number;
    artifact: Artifact;
    lease: Lease;
  }>((done, reject) => {
    let text = "";
    const timer = setTimeout(
      () => reject(new Error("owner child did not capture")),
      20000,
    );
    child.once("error", reject);
    child.stdout?.on("data", (chunk: Buffer) => {
      text += String(chunk);
      if (text.includes("\n")) {
        clearTimeout(timer);
        done(JSON.parse(text.trim()));
      }
    });
  });
  assert.equal(childReceipt.pid, child.pid);
  child.kill("SIGKILL");
  await eventually(
    () => diagnostic("status"),
    (s) => s.activeReads === 0 && s.images === 0,
    "kernel owner death releases its artifacts",
  );
  assert.equal((await acquire(childReceipt.artifact)).ok, false);
  pass(
    "actual owner crash invalidates held leases and handles",
    childReceipt.artifact.artifactId,
  );

  const resetRelay = await captureWire(
    socketPath("capture-reset.sock"),
    lab.socket,
  );
  closers.push(resetRelay.close);
  const resetClient = await publicCaptureClient(
    lab.root,
    socketPath("capture-reset.sock"),
    "capture-reset",
    "inline",
  );
  closers.push(resetClient.close);
  pass(
    "JS reset forces fresh native pixels",
    await verifyCaptureReset(
      resetClient.client,
      resetRelay.exchanges,
      String(pid),
    ),
  );

  const legacyRelay = await captureWire(
    socketPath("capture-legacy.sock"),
    lab.socket,
    true,
  );
  closers.push(legacyRelay.close);
  const legacy = await publicCaptureClient(
    lab.root,
    socketPath("capture-legacy.sock"),
    "capture-legacy",
    "inline",
  );
  closers.push(legacy.close);
  const legacyShot = await legacy.client.callTool({
    name: "macos_screenshot",
    arguments: { app: String(pid), format: "png" },
  });
  assert.notEqual(legacyShot.isError, true, resultText(legacyShot));
  const legacyCalls = legacyRelay.exchanges.filter(
    (r) => r.method === "perceive",
  );
  assert.equal(legacyCalls.length, 1);
  assert.equal(legacyCalls[0].artifactRequested, false);
  assert.equal(legacyCalls[0].artifacts.length, 0);
  assert.ok(legacyShot.content.some((item) => item.type === "image"));
  pass(
    "new client selects old-engine output before one capture request",
    legacyCalls,
  );
} catch (error) {
  failure = error;
} finally {
  for (const child of children)
    if (child.exitCode === null && child.signalCode === null)
      child.kill("SIGKILL");
  for (const close of closers.reverse()) {
    try {
      await close();
    } catch (error) {
      cleanupFailure ??= error;
    }
  }
  for (const fixture of extras) fixture.process.kill();
  try {
    await sessions.close();
    await lab.close();
  } catch (error) {
    cleanupFailure ??= error;
  }
  await writeFile(
    resolve(lab.artifact, "summary.json"),
    JSON.stringify(
      {
        ok: !failure && !cleanupFailure && passed.length === expected,
        expected,
        passed,
        evidence,
        error: failure ? String(failure) : null,
        cleanupError: cleanupFailure ? String(cleanupFailure) : null,
      },
      null,
      2,
    ),
  );
}
if (failure) throw failure;
if (cleanupFailure) throw cleanupFailure;
assert.equal(passed.length, expected);
