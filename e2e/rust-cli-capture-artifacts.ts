// VM-only CLI C2 acceptance. Native pixels and captured wire records are independent oracles.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  chmod,
  lstat,
  readFile,
  stat,
  unlink,
  writeFile,
} from "node:fs/promises";
import { resolve } from "node:path";
import { productLaunch } from "../scripts/product-entrypoints.js";
import { processEnv } from "./rust-action-settle-helpers.js";
import { captureWire } from "./rust-capture-artifact-wire.js";
import {
  type Artifact,
  engineCall,
  hash,
  type Lease,
} from "./rust-capture-artifacts-support.js";
import { buildCaptureFixture } from "./rust-capture-fixture.js";
import {
  type CaptureFixture,
  waitForEngineCaptureWindow,
} from "./rust-capture-readiness.js";
import { fixtureSessions } from "./rust-fixture-sessions.js";
import { data, eventually, setup } from "./rust-system-lifecycle-helpers.js";
import { socketPath } from "./socket-dir.js";

const expected = 7;
const lab = await setup({ suite: "rust-cli-capture-artifacts", expected });
const sessions = fixtureSessions(lab);
const owner = "cli-capture-oracle";
const foreign = "cli-capture-foreign";
const fixtures: CaptureFixture[] = [];
const relays: Awaited<ReturnType<typeof captureWire>>[] = [];
const passed: string[] = [];
const evidence: unknown[] = [];
let failure: unknown;
let cleanupFailure: unknown;
const pass = (name: string, details: unknown) => {
  passed.push(name);
  evidence.push({ name, details });
  console.log(`PASS ${name}`);
};

async function prepareRelay(path: string) {
  const before = await lstat(path);
  assert.ok(before.isSocket() && before.uid === process.getuid?.());
  await chmod(path, 0o600);
  const after = await lstat(path);
  assert.equal(after.dev, before.dev);
  assert.equal(after.ino, before.ino);
  assert.equal(after.mode & 0o777, 0o600);
  evidence.push({
    name: "cli-relay-mode",
    details: {
      path,
      before: before.mode & 0o777,
      after: after.mode & 0o777,
      uid: after.uid,
    },
  });
}

function runCli(socket: string, args: string[]) {
  const launch = productLaunch(lab.root, "cli", {
    ...processEnv(),
    MACOS_COMPUTER_USE_ENGINE_SOCKET: socket,
    MACOS_COMPUTER_USE_PRIVATE_ENGINE: "1",
    MACOS_COMPUTER_USE_PRIVATE_ENGINE_MODE: "engine-host",
    MACOS_COMPUTER_USE_E2E_TEST_GRANTS: "1",
    MACOS_COMPUTER_USE_RUST_APP_PREVIEW: "1",
  });
  return new Promise<{
    exit: number;
    json: {
      ok: boolean;
      data?: Record<string, unknown>;
      error?: { code: string };
    };
    stdout: string;
    stderr: string;
  }>((done, reject) => {
    const child = spawn(
      launch.command,
      [...launch.args, ...args, "--json", "--no-launch"],
      { cwd: lab.root, env: launch.env, stdio: ["ignore", "pipe", "pipe"] },
    );
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill("SIGTERM");
      reject(new Error("CLI capture timed out"));
    }, 70000);
    child.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.stdout.on("data", (chunk) => {
      stdout += String(chunk);
      if (stdout.length > 2_000_000) child.kill("SIGTERM");
    });
    child.stderr.on("data", (chunk) => {
      stderr = `${stderr}${chunk}`.slice(-4000);
    });
    child.once("close", (code) => {
      clearTimeout(timer);
      try {
        done({
          exit: code ?? 1,
          json: JSON.parse(stdout),
          stdout: stdout.slice(0, 4096),
          stderr,
        });
      } catch {
        reject(
          new Error(
            `CLI returned invalid JSON: ${stdout.slice(0, 4096)} ${stderr}`,
          ),
        );
      }
    });
  });
}

type FixtureState = {
  pid: number;
  windowNumber: number;
  compositorReady: boolean;
  frozen: boolean;
  frameNumber: number;
  keyWindowNumber: number;
  mainWindowNumber: number;
};

async function setFrozen(fixture: CaptureFixture, frozen: boolean) {
  const flag = `${fixture.state}.freeze`;
  if (frozen) await writeFile(flag, "frozen");
  else await unlink(flag);
  return await eventually(
    async () => {
      const state = JSON.parse(
        await readFile(fixture.state, "utf8"),
      ) as FixtureState;
      assert.equal(state.pid, fixture.process.pid);
      assert.equal(state.windowNumber, fixture.windowId);
      assert.equal(state.compositorReady, true);
      return state;
    },
    (state) => state.frozen === frozen,
    `fixture acknowledges frozen=${frozen}`,
    3_000,
  );
}

try {
  await sessions.open([owner, foreign]);
  const plan = data<{ observationId: string }>(
    await lab.call(
      { method: "system_read", kind: "launch", bundlePath: lab.bundlePath },
      owner,
    ),
  );
  const started = data<{ app: { pid: number } }>(
    await lab.call(
      {
        method: "system_action",
        observationId: plan.observationId,
        action: "start",
      },
      owner,
    ),
  );
  const fixture = await buildCaptureFixture(
    lab.root,
    lab.privateDirectory,
    fixtures,
    "CLI Capture Fixture",
    "dev.novnski.mcu.cli-capture",
    resolve(lab.root, "e2e/CLICaptureFixture.swift"),
  );
  const pid = fixture.process.pid;
  assert.ok(Number.isSafeInteger(fixture.windowId) && fixture.windowId > 0);
  const frozen = await setFrozen(fixture, true);
  evidence.push({ name: "cli-fixture-freeze", details: frozen });
  evidence.push({
    name: "cli-fixture-ax-readiness",
    details: await waitForEngineCaptureWindow(
      lab,
      owner,
      fixture,
      "CLI Binary Capture Fixture",
    ),
  });
  const screenshot = [
    "screenshot",
    String(pid),
    "--window",
    String(fixture.windowId),
  ];
  const relayPath = socketPath("cli-capture.engine");
  const relay = await captureWire(relayPath, lab.socket);
  relays.push(relay);
  await prepareRelay(relayPath);
  const output = resolve(lab.artifact, "capture.png");
  let before = relay.exchanges.length;
  const first = await runCli(relayPath, [...screenshot, "--out", output]);
  const firstReply = {
    exit: first.exit,
    stdout: first.stdout,
    stderr: first.stderr,
  };
  evidence.push({ name: "first-cli-capture-reply", details: firstReply });
  assert.equal(first.exit, 0, JSON.stringify(firstReply));
  const firstCalls = relay.exchanges.slice(before);
  const captures = firstCalls.filter((row) => row.method === "capture");
  assert.equal(captures.length, 1);
  assert.equal(captures[0].artifactRequested, true);
  assert.equal(captures[0].artifacts.length, 1);
  assert.equal(
    firstCalls.filter((row) => row.method === "capture_artifact").length,
    7,
  );
  const bytes = await readFile(output);
  assert.equal(hash(bytes), captures[0].artifacts[0].sha256);
  assert.equal(first.json.data?.bytes, bytes.length);
  assert.equal(first.json.data?.windowId, fixture.windowId);
  assert.equal((await stat(output)).mode & 0o777, 0o600);
  pass("CLI screenshot writes exact artifact bytes", {
    metadata: first.json.data,
    artifact: captures[0].artifacts[0],
  });

  before = relay.exchanges.length;
  const blocked = await runCli(relayPath, [...screenshot, "--out", output]);
  assert.notEqual(blocked.exit, 0);
  assert.equal(blocked.json.error?.code, "output_exists");
  assert.equal(
    relay.exchanges.slice(before).filter((row) => row.method === "capture")
      .length,
    0,
  );
  assert.equal(hash(await readFile(output)), hash(bytes));
  pass("existing output is preserved without another capture", blocked.json);

  before = relay.exchanges.length;
  const forced = await runCli(relayPath, [
    ...screenshot,
    "--out",
    output,
    "--force",
  ]);
  assert.equal(forced.exit, 0, forced.stdout);
  assert.equal(forced.json.data?.windowId, fixture.windowId);
  const forcedCalls = relay.exchanges
    .slice(before)
    .filter((row) => row.method === "capture");
  assert.equal(forcedCalls.length, 1);
  assert.equal(
    hash(await readFile(output)),
    forcedCalls[0].artifacts[0].sha256,
  );
  const replacementHash = hash(await readFile(output));
  pass("force replacement uses one verified capture", forced.json.data);

  before = relay.exchanges.length;
  const failed = await runCli(relayPath, [
    ...screenshot,
    "--out",
    resolve(lab.artifact, "missing-parent/capture.png"),
  ]);
  assert.notEqual(failed.exit, 0);
  assert.equal(
    relay.exchanges.slice(before).filter((row) => row.method === "capture")
      .length,
    1,
  );
  assert.equal(hash(await readFile(output)), replacementHash);
  pass("file-output failure does not repeat capture", failed.json);

  const oldPath = socketPath("cli-capture-old.engine");
  const old = await captureWire(oldPath, lab.socket, true);
  relays.push(old);
  await prepareRelay(oldPath);
  const legacy = await runCli(oldPath, [
    ...screenshot,
    "--out",
    resolve(lab.artifact, "legacy.png"),
  ]);
  assert.equal(legacy.exit, 0, legacy.stdout);
  assert.equal(legacy.json.data?.windowId, fixture.windowId);
  const legacyCalls = old.exchanges.filter((row) => row.method === "capture");
  assert.equal(legacyCalls.length, 1);
  assert.equal(legacyCalls[0].artifactRequested, false);
  assert.equal(legacyCalls[0].artifacts.length, 0);
  assert.ok((await readFile(resolve(lab.artifact, "legacy.png"))).length > 0);
  pass("old capability selects legacy before capture", legacy.json.data);

  const captured = await engineCall<{ screenshot: { artifact: Artifact } }>(
    lab.socket,
    owner,
    {
      method: "perceive",
      observe: {
        target: { kind: "pid", pid: started.app.pid },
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
  const leaseReply = await engineCall<{ lease: Lease }>(lab.socket, owner, {
    method: "capture_artifact",
    action: "acquire",
    artifactId: artifact.artifactId,
    engineInstanceId: artifact.engineInstanceId,
    leaseId: randomUUID(),
  });
  assert.ok(leaseReply.ok && leaseReply.data);
  const lease = leaseReply.data.data.lease;
  const count = async () => {
    const state = await lab.readFixture();
    assert.ok(
      "compatibilityClicks" in state &&
        typeof state.compatibilityClicks === "number",
    );
    return state.compatibilityClicks;
  };
  const effects = await count();
  for (const [session, id, instance] of [
    [foreign, artifact.artifactId, artifact.engineInstanceId],
    [owner, randomUUID(), artifact.engineInstanceId],
    [owner, artifact.artifactId, randomUUID()],
  ]) {
    const rejected = await engineCall(lab.socket, session, {
      method: "capture_artifact",
      action: "discard",
      artifactId: id,
      engineInstanceId: instance,
    });
    assert.equal(rejected.ok, false);
    assert.equal(rejected.error?.code, "capture_artifact_unavailable");
  }
  const discarded = await engineCall(lab.socket, owner, {
    method: "capture_artifact",
    action: "discard",
    artifactId: artifact.artifactId,
    engineInstanceId: artifact.engineInstanceId,
  });
  assert.equal(discarded.ok, true);
  const gone = await engineCall(lab.socket, owner, {
    method: "capture_artifact",
    action: "acquire",
    artifactId: artifact.artifactId,
    engineInstanceId: artifact.engineInstanceId,
    leaseId: randomUUID(),
  });
  assert.equal(gone.ok, false);
  assert.equal(hash(await readFile(lease.path)), artifact.sha256);
  assert.equal(
    (
      await engineCall(lab.socket, owner, {
        method: "capture_artifact",
        action: "validate",
        token: lease.token,
      })
    ).ok,
    true,
  );
  assert.equal(
    (
      await engineCall(lab.socket, owner, {
        method: "capture_artifact",
        action: "release",
        token: lease.token,
      })
    ).ok,
    true,
  );
  await eventually(
    () =>
      readFile(lease.path).then(
        () => false,
        () => true,
      ),
    Boolean,
    "discard unlinks after final reader",
  );
  assert.equal(await count(), effects);
  pass("discard is owner-bound, non-authoritative and reader-safe", {
    artifactId: artifact.artifactId,
    effects,
  });

  const animated = await setFrozen(fixture, false);
  assert.ok(animated.frameNumber > frozen.frameNumber);
  evidence.push({ name: "cli-fixture-animation", details: animated });
  evidence.push({
    name: "cli-fixture-ax-readiness",
    details: await waitForEngineCaptureWindow(
      lab,
      owner,
      fixture,
      "CLI Binary Capture Fixture",
    ),
  });
  before = relay.exchanges.length;
  let finished = false;
  const waiting = runCli(relayPath, [
    "wait",
    String(pid),
    "--settle",
    "--quiet",
    "200",
    "--timeout",
    "60000",
  ]).then(
    (reply) => {
      finished = true;
      return { reply };
    },
    (error: unknown) => {
      finished = true;
      return { error };
    },
  );
  const frameProgress = () => {
    const frames = relay.exchanges
      .slice(before)
      .filter((row) => row.method === "capture" && row.artifacts.length === 1);
    return {
      frames: frames.length,
      distinct: new Set(frames.map((row) => row.artifacts[0].sha256)).size,
    };
  };
  try {
    const progress = await eventually(
      async () => frameProgress(),
      ({ frames, distinct }) => (frames >= 60 && distinct > 50) || finished,
      "VisualSettle must consume at least 60 frames with more than 50 distinct image digests",
      60_000,
    );
    evidence.push({ name: "cli-visual-frame-progress", details: progress });
    if (finished) {
      const early = await waiting;
      if ("error" in early) throw early.error;
      assert.fail(
        `VisualSettle exited before freeze: ${JSON.stringify(early.reply)}`,
      );
    }
    const settledFixture = await setFrozen(fixture, true);
    assert.ok(settledFixture.frameNumber > animated.frameNumber);
    evidence.push({ name: "cli-fixture-settled", details: settledFixture });
    const result = await waiting;
    if ("error" in result) throw result.error;
    const settled = result.reply;
    assert.equal(settled.exit, 0, settled.stdout);
    const waitCalls = relay.exchanges.slice(before);
    const waitFrames = waitCalls.filter((row) => row.method === "capture");
    assert.ok(
      waitFrames.length > 50 &&
        waitFrames.every(
          (row) => row.artifactRequested && row.artifacts.length === 1,
        ),
    );
    assert.equal(waitCalls.filter((row) => row.method === "health").length, 1);
    assert.equal(
      waitCalls.filter((row) => row.method === "capture_artifact").length,
      waitFrames.length * 4,
    );
    pass("VisualSettle consumes more than fifty artifact frames", {
      frames: waitFrames.length,
      distinct: progress.distinct,
      result: settled.json.data,
    });
  } finally {
    await writeFile(`${fixture.state}.freeze`, "frozen");
    await waiting;
  }
} catch (error) {
  failure = error;
} finally {
  for (const relay of relays) {
    try {
      await relay.close();
    } catch (error) {
      cleanupFailure ??= error;
    }
  }
  for (const fixture of fixtures) fixture.process.kill();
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
