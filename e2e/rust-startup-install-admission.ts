// Real app/installer/process races. Controlled startup delay is separate from normal timing.
// Failure inventory: docs/research-map/evidence/engine-lifecycle-failure-modes.txt.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream, existsSync } from "node:fs";
import {
  chmod,
  cp,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, resolve } from "node:path";
import { startPromptWatch } from "./prompt-watch.js";
import {
  verifyPublicLayout,
  verifyRosetta,
} from "./rust-startup-install-architecture.js";
import {
  boundedLockContention,
  unsafeLockScenarios,
} from "./rust-startup-install-failures.js";
import {
  engine,
  eventually,
  fixtureCall,
  fixtureController,
  kernelSignatureLog,
  type Row,
  ready,
  runCli,
  status,
  stop,
} from "./rust-startup-install-wire.js";
import { signForTests } from "./sign.js";

assert.equal(process.env.MACOS_COMPUTER_USE_E2E_VM, "1");
assert.equal(
  execFileSync("/usr/sbin/sysctl", ["-n", "kern.hv_vmm_present"], {
    encoding: "utf8",
  }).trim(),
  "1",
  "startup races run only in the reusable VM",
);
const root = resolve(import.meta.dir, "..");
const artifact = resolve(
  root,
  `artifacts/rust-startup-install-admission-${Date.now()}`,
);
await mkdir(artifact, { recursive: true });
const helper = resolve(artifact, "startup-admission-fixture");
const candidate =
  process.env.MACOS_COMPUTER_USE_RUST_DISTRIBUTION_APP ??
  resolve(
    root,
    existsSync(resolve(root, "build/rust/macOS Computer Use Worker.app"))
      ? "build/rust/macOS Computer Use Worker.app"
      : "build/macOS Computer Use Worker.app",
  );
const executableName = execFileSync(
  "/usr/bin/plutil",
  [
    "-extract",
    "CFBundleExecutable",
    "raw",
    "-o",
    "-",
    resolve(candidate, "Contents/Info.plist"),
  ],
  { encoding: "utf8" },
).trim();
assert(executableName && !executableName.includes("/"));
const sourceCli = resolve(candidate, "Contents/MacOS/mcu");
const evidence: Row = {
  nativeArchitecture: process.arch,
  controlledStartupDelay:
    "VM-only delay before actual SystemUi setup; excluded from normal startup timing",
  distinctSourceUpdateRollbackRequiredSuite: "rust-distribution",
};
type Case = {
  name: string;
  app: string;
  executable: string;
  lock: string;
  directory: string;
  socket: string;
  receipt: string;
  release: string;
  env: NodeJS.ProcessEnv;
};
type Controller = ReturnType<typeof fixtureController>;
const cases: Case[] = [];
const holders: { controller: Controller; released: boolean }[] = [];
const apps: { controller: Controller; test: Case; resumed: boolean }[] = [];
const leases: { socket: string; session: string }[] = [];
async function testCase(name: string) {
  const directory = await mkdtemp(resolve(tmpdir(), "mcu-sa-"));
  await chmod(directory, 0o700);
  const parent = resolve(artifact, name, "Applications");
  await mkdir(parent, { recursive: true });
  const app = resolve(parent, "macOS Computer Use Worker.app");
  await cp(candidate, app, { recursive: true, preserveTimestamps: true });
  const fixtureHome = resolve(artifact, name, "fixture-home");
  await mkdir(fixtureHome);
  const socket = resolve(directory, "worker.sock.engine");
  const receipt = resolve(directory, "startup.json");
  const release = resolve(directory, "presentation-release");
  const result: Case = {
    name,
    app,
    executable: resolve(app, "Contents/MacOS", executableName),
    lock: resolve(parent, ".macos-computer-use-install.lock"),
    directory,
    socket,
    receipt,
    release,
    env: {
      ...process.env,
      HOME: fixtureHome,
      MACOS_COMPUTER_USE_E2E_TEST_GRANTS: "1",
      MACOS_COMPUTER_USE_PRIVATE_ENGINE: "1",
      MACOS_COMPUTER_USE_PRIVATE_ENGINE_MODE: "app",
      MACOS_COMPUTER_USE_RUST_APP_PREVIEW: "0",
      MACOS_COMPUTER_USE_WORKER_APP: app,
      MACOS_COMPUTER_USE_SOCKET_PATH: resolve(directory, "worker.sock"),
      MACOS_COMPUTER_USE_ENGINE_SOCKET: socket,
      MACOS_COMPUTER_USE_STARTUP_ADMISSION_RECEIPT: receipt,
      MACOS_COMPUTER_USE_ACTIVITY_DIR: resolve(directory, "activity"),
      MACOS_COMPUTER_USE_MIGRATION_SETTINGS_DOMAIN: `dev.novnski.mcu.startup.${process.pid}.${name}`,
      MACOS_COMPUTER_USE_LOG_STDERR: "0",
    },
  };
  delete result.env.MACOS_COMPUTER_USE_STARTUP_PRESENTATION_RELEASE_FILE;
  delete result.env.MACOS_COMPUTER_USE_EXIT_AFTER_MS;
  delete result.env.MACOS_COMPUTER_USE_STOP_FILE;
  cases.push(result);
  return result;
}
async function hold(test: Case) {
  const controller = fixtureController(helper, ["hold", test.lock], test.env);
  const value = { controller, released: false };
  holders.push(value);
  const locked = await controller.phase("locked");
  assert.equal(locked.mode, 0o600);
  assert.equal(locked.uid, process.getuid?.());
  assert.equal(locked.links, 1);
  return { value, locked };
}
async function release(holder: { controller: Controller; released: boolean }) {
  if (holder.released) return;
  holder.controller.command("release");
  holder.released = true;
  assert.equal(
    (await holder.controller.phase("released")).permanentLockPreserved,
    true,
  );
  await holder.controller.finish();
}
async function start(
  test: Case,
  executable = test.executable,
  architecture = "native",
  args: string[] = [],
) {
  const stderrPath = resolve(test.directory, `app-${apps.length}.stderr`);
  const controller = fixtureController(
    helper,
    [
      "suspend",
      executable,
      resolve(test.directory, `app-${apps.length}.stdout`),
      stderrPath,
      architecture,
      ...args,
    ],
    test.env,
  );
  const value = { controller, test, resumed: false };
  apps.push(value);
  const spawned = await controller.phase("spawned");
  assert.equal(spawned.suspended, true);
  return {
    value,
    spawned,
    stderrPath,
    resume() {
      if (!value.resumed) {
        controller.command("resume");
        value.resumed = true;
      }
    },
  };
}
async function receipt(test: Case, layout: Row) {
  await eventually(
    async () => existsSync(test.receipt),
    Boolean,
    "real app startup receipt",
  ).catch(async (error) => {
    // The app reports why it refused to start only on stderr, in a directory that is not retained.
    const stderr = await readFile(
      resolve(test.directory, `app-${apps.length - 1}.stderr`),
      "utf8",
    ).catch(() => "");
    throw new Error(
      `${error.message}; stderr: ${stderr.slice(-2000)}; kernel: ${kernelSignatureLog()}`,
    );
  });
  const metadata = await lstat(test.receipt);
  assert(metadata.isFile());
  assert.equal(metadata.mode & 0o7777, 0o600);
  assert.equal(metadata.uid, process.getuid?.());
  assert.equal(metadata.nlink, 1);
  const value = JSON.parse(await readFile(test.receipt, "utf8"));
  assert.equal(value.socketBound, true);
  assert.equal(value.releasedBeforeOperationLoop, true);
  const admission = value.admission;
  assert(admission?.mapped);
  for (const key of [
    "kernelReplyBytes",
    "expectedStructBytes",
    "regionInfoBytes",
    "vnodeInfoBytes",
    "vnodeInfoPathBytes",
    "vnodeStatBytes",
    "vnodeOffset",
    "vnodePathOffset",
    "loadedHeaderBytes",
  ])
    assert.equal(admission.mapped[key], layout[key], key);
  assert.equal(admission.mapped.regionContainsHeader, true);
  assert.equal(admission.mapped.device, admission.pinned.device);
  assert.equal(admission.mapped.inode, admission.pinned.inode);
  assert.match(admission.pinned.sha256, /^[0-9a-f]{64}$/);
  return value;
}
async function cleanApp(run: Awaited<ReturnType<typeof start>>) {
  await stop(run.value.test.socket);
  const exited = await run.value.controller.phase("exited");
  assert.equal(exited.exitCode, 0);
  assert.equal(exited.signal, 0);
  return run.value.controller.finish();
}
async function replaceBundle(test: Case) {
  const stage = resolve(dirname(test.app), "Staged.app");
  const retired = resolve(dirname(test.app), "Retired.app");
  await cp(candidate, stage, { recursive: true, preserveTimestamps: true });
  await rename(test.app, retired);
  await rename(stage, test.app);
  // Match the transaction: retire only this suite-owned bundle before EX release.
  await rm(retired, { recursive: true });
}
async function cli(test: Case, args: string[]) {
  return runCli(sourceCli, test.env, args);
}

let failure: unknown;
const cleanupFailures: string[] = [];
const watch = await startPromptWatch(root, [
  "dev.novnski.macos-computer-use.worker",
]);
try {
  const compilation = spawnSync(
    "xcrun",
    [
      "clang",
      "-std=c11",
      "-Wall",
      "-Wextra",
      "-Werror",
      "e2e/StartupInstallAdmissionFixture.c",
      "-o",
      helper,
    ],
    { cwd: root, encoding: "utf8" },
  );
  await writeFile(
    resolve(artifact, "fixture-compile.log"),
    `${compilation.stdout}${compilation.stderr}`,
  );
  assert.equal(
    compilation.status,
    0,
    "SDK fixture compile; see fixture-compile.log",
  );
  signForTests(helper);
  const layout = fixtureCall(helper, ["layout"], process.env);
  verifyPublicLayout(layout);
  evidence.publicSdkLayout = layout;

  const raw = await testCase("raw-dist");
  raw.env.MACOS_COMPUTER_USE_PRIVATE_ENGINE_MODE = "engine-host";
  raw.env.MACOS_COMPUTER_USE_RUST_APP_PREVIEW = "1";
  // A signed copy outside any bundle. The build no longer leaves one in dist/.
  const rawBinary = resolve(artifact, "mcu-app");
  await cp(
    resolve(candidate, "Contents/MacOS/macos-computer-use-worker"),
    rawBinary,
  );
  // Its bundle signature names resources this location lacks, so it signs for where it now is.
  signForTests(rawBinary);
  const rawRun = await start(raw, rawBinary, "native", ["--engine-host"]);
  rawRun.resume();
  const rawReceipt = await receipt(raw, layout);
  assert.equal(rawReceipt.admission.installLock, null);
  const digest = createHash("sha256");
  for await (const chunk of createReadStream(rawBinary)) digest.update(chunk);
  assert.equal(rawReceipt.admission.pinned.sha256, digest.digest("hex"));
  const rawReady = await ready(raw.socket, false);
  assert.equal(rawReady.buildId, rawReceipt.admission.pinned.sha256);
  evidence.rawDist = {
    receipt: rawReceipt,
    ready: rawReady,
    process: await cleanApp(rawRun),
  };

  const normal = await testCase("same-build-normal");
  const normalLock = await hold(normal);
  const normalRun = await start(normal);
  normalRun.resume();
  const waiting = await eventually(
    async () =>
      fixtureCall(
        helper,
        ["lockfd", String(normalRun.spawned.pid), normal.lock],
        normal.env,
      ),
    (value) => value.found === true,
    "normal app pinned before waiting on exclusive install admission",
  );
  assert.equal(existsSync(normal.socket), false);
  assert.equal(existsSync(normal.receipt), false);
  await release(normalLock.value);
  const normalReceipt = await receipt(normal, layout);
  assert.equal(
    normalReceipt.admission.installLock.inode,
    normalLock.locked.inode,
  );
  assert.equal(normalReceipt.admission.installLock.mode, 0o600);
  assert.equal(normalReceipt.admission.installLock.links, 1);
  assert.equal(normalReceipt.admission.installLock.uid, process.getuid?.());
  assert.equal(
    fixtureCall(helper, ["probe", normal.lock], normal.env).acquired,
    true,
    "SH released before the normal operation loop",
  );
  const normalReady = await ready(normal.socket, true);
  evidence.sameBuildNormalStartup = {
    waiting,
    receipt: normalReceipt,
    ready: normalReady,
    process: await cleanApp(normalRun),
  };
  evidence.rosetta = await verifyRosetta({
    root,
    artifact,
    appExecutable: normal.executable,
    runApp: async () => {
      const test = await testCase("rosetta");
      const run = await start(test, test.executable, "x86_64");
      run.resume();
      return {
        receipt: await receipt(test, layout),
        ready: await ready(test.socket, true),
        process: await cleanApp(run),
      };
    },
  });

  for (const timing of ["before-pin", "while-waiting"] as const) {
    const test = await testCase(`swap-${timing}`);
    const owner = await hold(test);
    const run = await start(test);
    let waitProof: Row | undefined;
    if (timing === "while-waiting") {
      run.resume();
      waitProof = await eventually(
        async () =>
          fixtureCall(
            helper,
            ["lockfd", String(run.spawned.pid), test.lock],
            test.env,
          ),
        (value) => value.found === true,
        "old executable pinned before swap",
      );
    }
    await replaceBundle(test);
    if (timing === "before-pin") run.resume();
    else await release(owner.value);
    const exited = await run.value.controller.phase("exited");
    assert.equal(
      exited.exitCode,
      78,
      `stale loaded app fails closed ${timing}`,
    );
    assert.equal(exited.signal, 0);
    assert.equal(existsSync(test.socket), false);
    assert.equal(existsSync(test.receipt), false);
    const startupFailure = await readFile(run.stderrPath, "utf8");
    assert.match(
      startupFailure,
      /executable (pathname|path)|installed executable changed|Cannot open the executable|executable changed while/i,
    );
    await release(owner.value);
    const permanent = await lstat(test.lock);
    assert.equal(permanent.ino, owner.locked.inode);
    assert.equal(permanent.nlink, 1);
    const processResult = await run.value.controller.finish();
    const replacement = await start(test);
    replacement.resume();
    const acceptedReceipt = await receipt(test, layout);
    const replacementReady = await ready(test.socket, true);
    evidence[`swap-${timing}`] = {
      originalPid: run.spawned.pid,
      suspendedSpawn: run.spawned,
      waitProof,
      oldExit: exited,
      startupFailure,
      processResult,
      replacementReceipt: acceptedReceipt,
      replacementReady,
      replacementProcess: await cleanApp(replacement),
    };
  }

  const delayed = await testCase("controlled-presentation-delay");
  delayed.env.MACOS_COMPUTER_USE_STARTUP_PRESENTATION_RELEASE_FILE =
    delayed.release;
  const delayedRun = await start(delayed);
  delayedRun.resume();
  const delayedReceipt = await receipt(delayed, layout);
  const beforeUi = await status(delayed.socket);
  assert.equal(beforeUi.ready, false);
  assert.equal(beforeUi.presentationReady, false);
  assert.equal(beforeUi.readinessMode, "operator_presentation");
  const session = "before-real-ui";
  assert.equal(
    (await engine(delayed.socket, { method: "session_connected" }, session)).ok,
    true,
  );
  leases.push({ socket: delayed.socket, session });
  const refused = await engine(delayed.socket, { method: "snapshot" }, session);
  assert.equal(refused.error?.code, "engine_not_ready");
  const stopRefusal = await engine(delayed.socket, {
    method: "lifecycle",
    action: "shutdown_if_idle",
    expectedInstanceId: beforeUi.instanceId,
  });
  assert.equal(stopRefusal.data?.data.accepted, false);
  await writeFile(delayed.release, "release\n", { mode: 0o600, flag: "wx" });
  const afterUi = await eventually(
    async () => status(delayed.socket),
    (value) => value.ready && value.presentationReady,
    "actual SystemUi setup enables ordinary work",
  );
  const allowed = await engine(delayed.socket, { method: "snapshot" }, session);
  assert.equal(allowed.ok, true, JSON.stringify(allowed.error));
  assert.equal(
    (await engine(delayed.socket, { method: "session_disconnected" }, session))
      .ok,
    true,
  );
  leases.length = 0;
  evidence.controlledReadiness = {
    receipt: delayedReceipt,
    beforeUi,
    refused,
    stopRefusal,
    afterUi,
    allowedMethod: allowed.data?.method,
    process: await cleanApp(delayedRun),
  };

  const failureHarness = { helper, testCase, start, hold, release };
  evidence.unsafeLocks = await unsafeLockScenarios(failureHarness);
  evidence.boundedContention = await boundedLockContention(failureHarness);

  // Same-build transactions expose lock/relaunch deadlocks without requiring a historical
  // candidate. The rust-distribution gate separately requires distinct-source upgrade/rollback.
  normal.receipt = resolve(normal.directory, "transaction-before.json");
  normal.env.MACOS_COMPUTER_USE_STARTUP_ADMISSION_RECEIPT = normal.receipt;
  const beforeUpdate = await start(normal);
  beforeUpdate.resume();
  await receipt(normal, layout);
  const initial = await ready(normal.socket, true);
  normal.receipt = resolve(normal.directory, "transaction-update.json");
  normal.env.MACOS_COMPUTER_USE_STARTUP_ADMISSION_RECEIPT = normal.receipt;
  const update = await cli(normal, [
    "install",
    candidate,
    "--destination",
    normal.app,
  ]);
  await beforeUpdate.value.controller.phase("exited");
  await beforeUpdate.value.controller.finish();
  const updateReceipt = await receipt(normal, layout);
  const updated = await ready(normal.socket, true);
  assert.notEqual(updated.instanceId, initial.instanceId);
  assert.equal(updated.buildId, initial.buildId);
  normal.receipt = resolve(normal.directory, "transaction-rollback.json");
  normal.env.MACOS_COMPUTER_USE_STARTUP_ADMISSION_RECEIPT = normal.receipt;
  const rollback = await cli(normal, ["rollback", "--destination", normal.app]);
  const rollbackReceipt = await receipt(normal, layout);
  const rolledBack = await ready(normal.socket, true);
  assert.notEqual(rolledBack.instanceId, updated.instanceId);
  assert.equal(rolledBack.buildId, initial.buildId);
  assert.equal(
    (await lstat(normal.lock)).ino,
    normalLock.locked.inode,
    "transactional update/rollback never replace the permanent lock",
  );
  assert.equal(
    fixtureCall(helper, ["probe", normal.lock], normal.env).acquired,
    true,
  );
  await stop(normal.socket);
  evidence.sameBuildTransactions = {
    initial,
    update,
    updateReceipt,
    updated,
    rollback,
    rollbackReceipt,
    rolledBack,
  };
} catch (error) {
  failure = error;
} finally {
  for (const holder of holders) {
    try {
      await release(holder);
    } catch (error) {
      cleanupFailures.push(String(error));
    }
  }
  for (const test of cases) {
    try {
      if (!existsSync(test.release))
        await writeFile(test.release, "release\n", { mode: 0o600, flag: "wx" });
    } catch (error) {
      cleanupFailures.push(String(error));
    }
  }
  for (const app of apps) {
    if (!app.resumed) {
      app.controller.command("resume");
      app.resumed = true;
    }
  }
  for (const lease of leases) {
    try {
      await engine(
        lease.socket,
        { method: "session_disconnected" },
        lease.session,
      );
    } catch (error) {
      cleanupFailures.push(String(error));
    }
  }
  for (const test of cases) {
    try {
      await stop(test.socket);
    } catch (error) {
      cleanupFailures.push(String(error));
    }
  }
  for (const app of apps) {
    try {
      await app.controller.finish();
    } catch (error) {
      cleanupFailures.push(String(error));
    }
  }
  const windows = await watch.stop();
  evidence.promptWatch = windows;
  if (windows.prompts.length || windows.setupWindows.length)
    cleanupFailures.push(
      "startup suite exposed a permission/security/setup window",
    );
  await writeFile(
    resolve(artifact, "startup-install-admission-evidence.json"),
    JSON.stringify(
      {
        suite: "rust-startup-install-admission",
        ok: !failure && !cleanupFailures.length,
        evidence,
        error: failure ? String(failure) : null,
        cleanupFailures,
        noForcedKill: true,
      },
      null,
      2,
    ),
  );
}
if (failure) throw failure;
assert.deepEqual(cleanupFailures, []);
console.log(
  `PASS rust-startup-install-admission; artifact ${artifact}/startup-install-admission-evidence.json`,
);
