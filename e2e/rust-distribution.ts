// Failure inventory: invalid signing identity overwrites app; second worker survives restart;
// update kills an in-flight native request; rollback replays input; damaged copy becomes installed;
// startup requires Node/Bun/Swift; repair loses previous complete app; uninstall deletes user data.
// More in rust-distribution-alert.ts and rust-distribution-recovery.ts. VM only. Upgrade proof needs
// two certificate-signed builds with different build IDs; `bun run build` prepares the predecessor.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import {
  chmod,
  cp,
  mkdir,
  mkdtemp,
  readFile,
  rename,
  writeFile,
} from "node:fs/promises";
import { createConnection, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { dirname, resolve } from "node:path";
import type { BackgroundApp } from "./focus-guard.js";
import { startPromptWatch } from "./prompt-watch.js";
import {
  captureAlertFlow,
  unexplainedPrompts,
} from "./rust-distribution-alert.js";
import {
  dropMutationReply,
  engineCall,
} from "./rust-distribution-disconnect.js";
import {
  distributionInputs,
  launchBatchFixture,
} from "./rust-distribution-inputs.js";
import {
  installedRecovery,
  stagedRecovery,
} from "./rust-distribution-recovery.js";

assert.equal(
  process.env.MACOS_COMPUTER_USE_E2E_VM,
  "1",
  "VM-only distribution suite",
);
assert.equal(
  execFileSync("/usr/sbin/sysctl", ["-n", "kern.hv_vmm_present"], {
    encoding: "utf8",
  }).trim(),
  "1",
);
const root = resolve(import.meta.dir, "..");
const captureChecks = !process.argv.includes("--no-capture");
const artifact = resolve(root, `artifacts/rust-distribution-${Date.now()}`);
await mkdir(artifact, { recursive: true });
const privateDir = await mkdtemp(resolve(tmpdir(), "mcu-rd-"));
await chmod(privateDir, 0o700);
const home = resolve(artifact, "home");
await mkdir(home);
const { candidate, previous, upgradeInputs } = distributionInputs(root);
const sourceCli = resolve(candidate, "Contents/MacOS/mcu");
const destination = resolve(home, "Applications/macOS Computer Use Worker.app");
const cli = resolve(destination, "Contents/MacOS/mcu");
const socket = resolve(privateDir, "engine.sock");
const env = {
  ...process.env,
  HOME: home,
  MACOS_COMPUTER_USE_WORKER_APP: destination,
  MACOS_COMPUTER_USE_ENGINE_SOCKET: socket,
  MACOS_COMPUTER_USE_ACTIVITY_DIR: resolve(privateDir, "activity"),
  MACOS_COMPUTER_USE_MIGRATION_SETTINGS_DOMAIN: `dev.novnski.macos-computer-use.distribution.${process.pid}`,
  MACOS_COMPUTER_USE_LOG_STDERR: "0",
};
type Data = {
  buildId: string;
  appBuildId: string;
  sourceBuildId: string;
  installed: string;
  rollback: string;
  restarted: boolean;
  status: string;
  pid: number;
  ready: boolean;
  presentationReady: boolean;
  readinessMode: string;
  instanceId: string;
  checks: { id: string; status: string }[];
  elements: {
    title?: string;
    role?: string;
    id: string;
    frame?: { x: number; y: number; width: number; height: number };
  }[];
  windows: { windowId: number }[];
  menuBar: { items: unknown[] };
  error?: { code: string };
  path: string;
};
const transcript: unknown[] = [];
const checks: string[] = [];
async function mcu(
  args: string[],
  expected = 0,
  executable = existsSync(cli) ? cli : sourceCli,
) {
  const started = Date.now();
  const child = Bun.spawn([executable, ...args, "--json"], {
    cwd: root,
    env,
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exit] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  const result = JSON.parse(stdout);
  transcript.push({ args, exit, ms: Date.now() - started, result, stderr });
  if (expected === -1)
    assert.ok(
      exit === 0 || exit === 1,
      `${args.join(" ")}: ${stdout} ${stderr}`,
    );
  else assert.equal(exit, expected, `${args.join(" ")}: ${stdout} ${stderr}`);
  return (result.data ?? { error: result.error }) as Data;
}
const engine = (request: Record<string, unknown>, session?: string) =>
  engineCall(socket, request, session);
async function eventually<T>(
  read: () => Promise<T>,
  accept: (value: T) => boolean,
  label: string,
) {
  const end = Date.now() + 15000;
  let value = await read();
  while (!accept(value) && Date.now() < end) {
    await Bun.sleep(50);
    value = await read();
  }
  assert.ok(accept(value), `${label}: ${JSON.stringify(value)}`);
  return value;
}
const worker = () =>
  engine({ method: "lifecycle", action: "status" }).catch(
    () => ({}) as Record<string, unknown>,
  );
const capture = captureAlertFlow({
  root,
  directory: privateDir,
  mcu,
  worker,
  until: eventually,
});
const watch = await startPromptWatch(root, [
  "dev.novnski.macos-computer-use.worker",
]);
let fixture: BackgroundApp | undefined;
let pending: Socket | undefined;
let failure: string | undefined;
try {
  await capture.baseline();
  assert.ok(
    previous,
    `MACOS_COMPUTER_USE_RUST_PREVIOUS_APP must name a different-build-ID Rust app signed with the same certificate; build receipt: ${JSON.stringify(upgradeInputs ?? null)}`,
  );
  const old = await mcu(
    ["install", previous, "--destination", destination],
    0,
    resolve(previous, "Contents/MacOS/mcu"),
  );
  assert.equal(old.installed, destination);
  assert.ok(old.buildId);
  // The build receipt names this predecessor.
  if (!process.env.MACOS_COMPUTER_USE_RUST_PREVIOUS_APP)
    assert.equal(old.sourceBuildId, upgradeInputs?.previous?.buildId);
  checks.push("certificate-verified transactional fresh installation");
  const damaged = resolve(artifact, "Damaged.app");
  await cp(candidate, damaged, { recursive: true });
  await writeFile(
    resolve(damaged, "Contents/MacOS/mcu-server"),
    "corrupt signed component",
  );
  await mcu(["install", damaged, "--destination", destination], 1, sourceCli);
  assert.equal((await mcu(["version"])).appBuildId, old.sourceBuildId);
  const appDirectory = dirname(destination);
  const stageName = `.macos-computer-use-stage-${randomUUID()}.app`;
  const retiredName = `.macos-computer-use-retired-${randomUUID()}.app`;
  const recoveryStage = resolve(appDirectory, stageName);
  await cp(candidate, recoveryStage, { recursive: true });
  await rename(
    destination,
    resolve(appDirectory, ".macos-computer-use-rollback.app"),
  );
  await writeFile(
    resolve(appDirectory, ".macos-computer-use-install.json"),
    JSON.stringify({ destination, stage: stageName, retired: retiredName }),
    { mode: 0o600 },
  );
  await mcu(["repair", "--destination", destination], 0, sourceCli);
  assert.equal(existsSync(recoveryStage), false);
  assert.equal(
    existsSync(resolve(appDirectory, ".macos-computer-use-install.json")),
    false,
  );
  checks.push(
    "damaged candidate refusal and recovery from interrupted filesystem replacement",
  );
  const doctor = await mcu(["doctor", "--passive"], -1);
  assert.equal(
    doctor.checks.find((check) => check.id === "signature")?.status,
    "ok",
  );
  // Without capture checks no alert can appear, so upgrade and rollback are proven on their own.
  if (captureChecks) {
    const outcome = await capture.activeDoctor("fresh-install");
    checks.push(`first capture after a fresh install: alert ${outcome}`);
  } else assert.equal((await mcu(["status"])).ready, true);
  const owner = await mcu(["status", "--no-launch"]);
  assert.equal(owner.buildId, old.buildId);
  assert.equal(owner.ready, true);
  assert.equal(owner.presentationReady, true);
  assert.equal(owner.readinessMode, "operator_presentation");
  await mcu(["stop", "--expected-instance", randomUUID(), "--no-launch"], 1);
  assert.equal(
    (await mcu(["status", "--no-launch"])).instanceId,
    owner.instanceId,
  );
  const before = await engine({ method: "lifecycle", action: "status" });
  assert.equal(typeof before.pid, "number");
  checks.push(
    "installed LaunchServices app starts and passive doctor verifies live grants",
  );
  const fixtureState = resolve(privateDir, "fixture.json");
  fixture = await launchBatchFixture(root, artifact, fixtureState);
  const state = async () =>
    JSON.parse(await readFile(fixtureState, "utf8")) as {
      pid: number;
      count: number;
      active: boolean;
      name: string;
    };
  const fixturePid = String((await state()).pid);
  const observation = await mcu(["observe", fixturePid, "--limit", "1000"]);
  assert.ok(observation.elements.some((row) => row.title === "Increment"));
  assert.ok(observation.windows.length > 0);
  const scoped = await mcu([
    "observe",
    fixturePid,
    "--window",
    String(observation.windows[0].windowId),
    "--menu-bar",
    "--limit",
    "1000",
  ]);
  assert.equal(scoped.windows.length, 1);
  assert.ok(Array.isArray(scoped.menuBar.items));
  const count = (await state()).count;
  let expectedCount = count + 1;
  await mcu([
    "click",
    fixturePid,
    "--role",
    "button",
    "--title",
    "Increment",
    "--exact",
  ]);
  await eventually(
    state,
    (value) => value.count === expectedCount,
    "one real native click",
  );
  const button = observation.elements.find(
    (row) => row.role === "AXButton" && row.title === "Increment",
  )?.frame;
  const axWindow = observation.elements.find(
    (row) => row.role === "AXWindow" && row.title === "Batch Fixture",
  )?.frame;
  assert.ok(
    button && axWindow,
    "Actual AX frames are required for the window-local coordinate test",
  );
  await mcu([
    "click",
    fixturePid,
    "--x",
    String(button.x + button.width / 2 - axWindow.x),
    "--y",
    String(button.y + button.height / 2 - axWindow.y),
  ]);
  expectedCount++;
  await eventually(
    state,
    (value) => value.count === expectedCount,
    "CLI window-local points bind to real AX origin exactly once",
  );
  assert.equal((await state()).active, false);
  await mcu(
    ["click", fixturePid, "--title", "a target which does not exist"],
    1,
  );
  assert.equal((await state()).count, expectedCount);
  await mcu(["set", fixturePid, "CLI λ", "--role", "AXTextField"]);
  await writeFile(`${fixtureState}.cmd.1`, "show_window");
  await eventually(
    state,
    (value) => value.name === "CLI λ",
    "native AX value set",
  );
  const png = resolve(artifact, "fixture.png");
  if (captureChecks) {
    await mcu(["screenshot", fixturePid, "--out", png]);
    assert.equal(
      (await readFile(png)).subarray(0, 8).toString("hex"),
      "89504e470d0a1a0a",
    );
    await mcu(["screenshot", fixturePid, "--out", png], 1);
  }
  checks.push(
    "real fixture observation/click/refusal/no replay/PNG capture/no overwrite",
  );
  const proxy = await dropMutationReply(
    resolve(privateDir, "lost.sock"),
    socket,
  );
  try {
    env.MACOS_COMPUTER_USE_ENGINE_SOCKET = resolve(privateDir, "lost.sock");
    const lost = await mcu(
      [
        "click",
        fixturePid,
        "--role",
        "button",
        "--title",
        "Increment",
        "--exact",
      ],
      3,
    );
    assert.equal(lost.error?.code, "outcome_unknown");
    expectedCount++;
    await eventually(
      state,
      (value) => value.count === expectedCount,
      "lost reply still delivered exactly one real native action",
    );
    assert.equal(proxy.receipt.mutationRequests, 1);
    assert.equal(proxy.receipt.droppedReplies, 1);
    await writeFile(
      resolve(artifact, "lost-reply.json"),
      `${JSON.stringify(proxy.receipt, null, 2)}\n`,
    );
    checks.push(
      "actual native mutation reply dropped: CLI exits 3 and dispatches exactly once",
    );
  } finally {
    env.MACOS_COMPUTER_USE_ENGINE_SOCKET = socket;
    await proxy.close();
  }
  pending = createConnection(socket);
  await new Promise<void>((yes, no) => {
    pending?.once("connect", yes);
    pending?.once("error", no);
  });
  pending.write(
    `${JSON.stringify({ op: "call", id: randomUUID(), trace: { traceId: randomUUID(), spanId: randomUUID() }, timeout_ms: 30000, session_id: "distribution-busy", request: { method: "wait", target: { kind: "pid", pid: Number(fixturePid) }, condition: { kind: "element_exists", identifier: "distribution.never.exists" }, timeoutMs: 30000 } })}\n`,
  );
  await eventually(
    () => engine({ method: "lifecycle", action: "status" }),
    (value) => value.busy === true || Number(value.activeRequests) > 0,
    "real engine request held in flight",
  );
  await mcu(["install", candidate, "--destination", destination], 1, sourceCli);
  assert.equal(
    (await engine({ method: "lifecycle", action: "status" })).pid,
    before.pid,
  );
  assert.equal((await state()).count, expectedCount);
  pending.destroy();
  pending = undefined;
  await eventually(
    () => engine({ method: "lifecycle", action: "status" }),
    (value) => value.busy === false && Number(value.activeRequests) === 0,
    "disconnect cancels the in-flight read",
  );
  checks.push(
    "busy update refused while an actual native request is running; no worker kill/replay",
  );
  const upgraded = await mcu(
    ["install", candidate, "--destination", destination, "--restart"],
    0,
    sourceCli,
  );
  assert.notEqual(
    upgraded.buildId,
    old.buildId,
    "Upgrade must install a different build",
  );
  assert.notEqual(
    upgraded.sourceBuildId,
    old.sourceBuildId,
    "Upgrade source must differ; resigning identical source does not establish upgrade coverage",
  );
  const after = await engine({ method: "lifecycle", action: "status" });
  assert.notEqual(after.pid, before.pid);
  assert.equal(after.buildId, upgraded.buildId);
  assert.equal((await state()).count, expectedCount);
  if (captureChecks) {
    // Same path and signer, new code: record whether macOS asks again.
    const outcome = await capture.activeDoctor("in-place-upgrade");
    const upgradedPng = resolve(artifact, "fixture-upgraded.png");
    await mcu(["screenshot", fixturePid, "--out", upgradedPng]);
    assert.equal(
      (await readFile(upgradedPng)).subarray(0, 8).toString("hex"),
      "89504e470d0a1a0a",
    );
    checks.push(`capture after in-place upgrade works: alert ${outcome}`);
  }
  await mcu(["restart"]);
  const restarted = await engine({ method: "lifecycle", action: "status" });
  assert.notEqual(restarted.pid, after.pid);
  const rolled = await mcu(
    ["rollback", "--destination", destination, "--restart"],
    0,
    sourceCli,
  );
  assert.equal(rolled.buildId, old.buildId);
  assert.equal(
    (await engine({ method: "lifecycle", action: "status" })).buildId,
    old.buildId,
  );
  assert.equal((await state()).count, expectedCount);
  checks.push(
    "different-build upgrade/restart/rollback preserve real fixture state and do not replay input",
  );
  const slot = resolve(
    dirname(destination),
    ".macos-computer-use-rollback.app/Contents/Resources/mcp/skills/macos-computer-use/SKILL.md",
  );
  const intact = await readFile(slot);
  await writeFile(slot, "damaged predecessor");
  const refused = await mcu(
    ["rollback", "--destination", destination, "--restart"],
    1,
    sourceCli,
  );
  assert.equal(refused.error?.code, "package_incomplete");
  assert.equal((await mcu(["version"])).appBuildId, old.sourceBuildId);
  assert.equal((await state()).count, expectedCount);
  await writeFile(slot, intact);
  checks.push(
    "damaged predecessor refused without replacing the valid installation",
  );
  const recovery = {
    mcu,
    worker,
    until: eventually,
    count: async () => (await state()).count,
    destination,
    sourceCli,
    candidate,
    previous,
    home,
    checks,
    builds: { old, upgraded },
  };
  await installedRecovery(recovery);
  const processes = execFileSync("/bin/ps", ["-axo", "pid=,command="], {
    encoding: "utf8",
  })
    .split("\n")
    .filter(
      (line) =>
        line.includes(destination) &&
        line.includes("macos-computer-use-worker"),
    );
  assert.equal(
    processes.length,
    1,
    `Expected one installed worker: ${processes.join("\n")}`,
  );
  const helper = resolve(
    destination,
    "Contents/Helpers/macOS Computer Use Scripts.app",
  );
  execFileSync("codesign", ["--verify", "--deep", "--strict", destination]);
  execFileSync("codesign", ["--verify", "--strict", helper]);
  const dependencies = execFileSync(
    "otool",
    ["-L", resolve(destination, "Contents/MacOS/macos-computer-use-worker")],
    { encoding: "utf8" },
  );
  assert.doesNotMatch(
    dependencies,
    /libswift|libnode|libbun|\/opt\/homebrew|\/usr\/local/,
  );
  await writeFile(resolve(artifact, "dependencies.txt"), dependencies);
  checks.push(
    "one worker; worker/helper signatures; native runtime dylib closure",
  );
  const preserved = resolve(
    home,
    "Library/Application Support/macOS Computer Use MCP/user-data.txt",
  );
  await mkdir(
    resolve(home, "Library/Application Support/macOS Computer Use MCP"),
    { recursive: true },
  );
  await writeFile(preserved, "preserve-me");
  await mcu(["repair", "--destination", destination], 0, sourceCli);
  await mcu(["uninstall", "--destination", destination], 0, sourceCli);
  assert.equal(existsSync(destination), false);
  assert.equal(await readFile(preserved, "utf8"), "preserve-me");
  await mcu(["doctor", "--no-launch"], 2, sourceCli);
  await mcu(["status", "--no-launch"], 2, sourceCli);
  checks.push(
    "repair/uninstall preserve user data and leave worker unreachable",
  );
  await stagedRecovery(recovery);
} catch (error) {
  failure = error instanceof Error ? error.stack : String(error);
} finally {
  pending?.destroy();
  // Leave no alert and no installed worker behind, even after a failure.
  const cleanupFailure = await capture
    .leaveNothingBehind(
      captureChecks ? 3000 : 500,
      existsSync(destination)
        ? () => mcu(["uninstall", "--destination", destination], 0, sourceCli)
        : undefined,
    )
    .catch((error) => `Cleanup failed: ${String(error)}`);
  failure ??= cleanupFailure;
  fixture?.kill();
  await fixture?.exited;
  await cp(
    resolve(privateDir, "fixture.json"),
    resolve(artifact, "fixture-state.json"),
  ).catch(() => {});
  const observations = await watch.stop();
  // Only the alert this suite answered may appear.
  const unexplained = unexplainedPrompts(observations.prompts, capture.alerts);
  if (
    !observations.started ||
    unexplained.length ||
    observations.setupWindows.length ||
    observations.frontmost.length
  )
    failure ??=
      "Permission or worker setup windows appeared; see prompt-watch.json";
  await writeFile(
    resolve(artifact, "prompt-watch.json"),
    `${JSON.stringify({ ...observations, unexplained, alerts: capture.alerts }, null, 2)}\n`,
  );
  await writeFile(
    resolve(artifact, "result.json"),
    `${JSON.stringify({ ok: !failure, suite: "rust-distribution", candidate, previous, upgradeInputs, destination, privateDir, captureChecks, checks, alerts: capture.alerts, failure, cleanupFailure, transcript, repeat: "bun run build; MACOS_COMPUTER_USE_E2E_VM=1 bun e2e/rust-distribution.ts" }, null, 2)}\n`,
  );
}
if (failure) throw new Error(failure);
console.log(JSON.stringify({ ok: true, artifact, checks: checks.length }));
