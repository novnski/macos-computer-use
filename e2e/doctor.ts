// `mcu doctor` states through the real binary and real workers:
//   bun e2e/doctor.ts   (run under the shared E2E lock; needs `bun run build` first)
// - healthy: doctor launches the staged signed test worker on a private socket through
//   LaunchServices, confirms Accessibility with a real AX read and Screen Recording with a capture
// - passive: the same worker, no AX read and no capture
// - worker down: --no-launch against an unused socket (exit 2)
// - app missing: an override that points nowhere (exit 2)
// - missing grants: the same granted test worker launched with the test-only
//   --e2e-simulate-missing-grants flag (native/TestSimulation.swift), so it reports both grants
//   missing (exit 1). A real ungranted bundle is never launched: on macOS 27 that showed the
//   system's Accessibility dialog on the user's screen.
// A watcher (e2e/prompt-watch.ts) proves the run showed the user nothing: no window from the
// system's permission/security agents, no worker setup window, and the worker never in front.
// Doctor runs with a temporary HOME so client configs, skills and browser manifests are the
// suite's own; the worker apps run with the user's session as usual.
// Writes artifacts/doctor-<time>/result.json and each report.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import {
  productLaunch,
  productRuntime,
} from "../scripts/product-entrypoints.js";
import { activityArgs } from "../src/activity.js";
import { assertUserFocusKept, frontmostApp } from "./focus-guard.js";
import { startPromptWatch } from "./prompt-watch.js";
import { socketPath } from "./socket-dir.js";
import {
  removeStoppedSocket,
  stageTestWorker,
  waitForConsentSettled,
} from "./test-worker.js";

const root = resolve(import.meta.dir, "..");
const cli =
  productRuntime() === "rust"
    ? productLaunch(root, "cli").command
    : resolve(root, "dist/cli.js");
assert.ok(existsSync(cli), "Run bun run build");
const directory = resolve(
  root,
  `artifacts/doctor-${new Date().toISOString().replace(/[:.]/g, "-")}`,
);
await mkdir(directory, { recursive: true });
const app = await stageTestWorker(root);
const home = realpathSync(await mkdtemp(resolve(tmpdir(), "mcu-doctor-")));
const healthySocket = socketPath("d.sock");
const simulatedSocket = socketPath("u.sock");
const unusedSocket = socketPath("x.sock");
const focusAtStart = frontmostApp();
const watch = await startPromptWatch(root, [
  "dev.novnski.macos-computer-use.worker",
]);
const started = Date.now();

const checks: { check: string; passed: boolean; detail?: unknown }[] = [];
const blocked: { check: string; reason: string }[] = [];
function check(name: string, passed: boolean, detail?: unknown) {
  checks.push({
    check: name,
    passed,
    ...(detail === undefined ? {} : { detail }),
  });
  console.error(`${passed ? "✓" : "✗"} ${name}`);
}

type Check = {
  id: string;
  status: string;
  summary: string;
  detail?: Record<string, unknown>;
};
type Report = { status: string; exitCode: number; checks: Check[] };
// Workers that doctor launches get the suites' test-only grants and private activity timeline,
// like every other suite's worker (e2e/test-worker.ts sets both on import).
const testWorkerEnv = Object.fromEntries(
  [
    "MACOS_COMPUTER_USE_E2E_TEST_GRANTS",
    "MACOS_COMPUTER_USE_E2E_VM",
    "MACOS_COMPUTER_USE_ACTIVITY_DIR",
  ].flatMap((key) =>
    process.env[key] ? [[key, process.env[key] as string]] : [],
  ),
);
async function doctor(
  name: string,
  args: string[],
  env: Record<string, string>,
): Promise<{ exit: number; report: Report }> {
  const selected = productLaunch(root, "cli", {
    PATH: process.env.PATH ?? "",
    HOME: home,
    MACOS_COMPUTER_USE_GATEWAY_DIR: resolve(home, "gateway"),
    ...testWorkerEnv,
    ...env,
  });
  const child = Bun.spawn(
    [selected.command, ...selected.args, "doctor", "--json", ...args],
    {
      cwd: root,
      env: selected.env,
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  const [out, err] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  const exit = await child.exited;
  const parsed = JSON.parse(out) as { data: Report };
  await writeFile(
    resolve(directory, `${name}.json`),
    `${JSON.stringify({ exit, stderr: err, report: parsed.data }, null, 2)}\n`,
  );
  return { exit, report: parsed.data };
}
const find = (report: Report, id: string) =>
  (Array.isArray(report.checks)
    ? report.checks.find((item) => item.id === id)
    : undefined) ?? {
    id,
    status: "missing",
    summary: `Required doctor check absent: ${id}`,
  };
const { queryWorker } = await import("../src/native.js");
const query = (socket: string, method: string) => queryWorker(method, socket);
async function stopWorker(socket: string) {
  await waitForConsentSettled(() => query(socket, "permissions"));
  await query(socket, "shutdown_if_idle").catch(() => {});
  await removeStoppedSocket(socket, () => query(socket, "permissions"));
}

let cleaned: Promise<void> | undefined;
/** Stops this suite's workers; also on Ctrl-C or SIGTERM, so no worker is left behind. */
function cleanup(): Promise<void> {
  cleaned ??= (async () => {
    await stopWorker(healthySocket).catch(() => {});
    await stopWorker(simulatedSocket).catch(() => {});
  })();
  return cleaned;
}
for (const signal of ["SIGINT", "SIGTERM"] as const)
  process.once(signal, () => {
    void cleanup()
      .then(() => rm(home, { recursive: true, force: true }))
      .finally(() => process.exit(130));
  });
try {
  // ------------------------------------------------------------- healthy
  const healthy = await doctor("healthy", [], {
    MACOS_COMPUTER_USE_APP_PATH: app,
    MACOS_COMPUTER_USE_SOCKET_PATH: healthySocket,
  });
  const worker = find(healthy.report, "worker");
  const ax = find(healthy.report, "accessibility");
  const screen = find(healthy.report, "screen_recording");
  check(
    "healthy: doctor launched the worker through LaunchServices and reached it",
    worker.status === "ok" && worker.detail?.launched === true,
    worker,
  );
  check(
    "healthy: app, signature and runtime checks pass",
    ["runtime", "app", "signature"].every(
      (id) => find(healthy.report, id).status === "ok",
    ),
    ["runtime", "app", "signature"].map((id) => find(healthy.report, id)),
  );
  const runtime = find(healthy.report, "runtime");
  const executable = runtime.detail?.executable;
  check(
    "healthy: runtime is the actual native Rust CLI",
    runtime.status === "ok" &&
      runtime.detail?.runtime === "rust" &&
      typeof executable === "string" &&
      executable.endsWith("/Contents/MacOS/mcu") &&
      existsSync(executable),
    runtime,
  );
  if (ax.detail?.trusted !== true)
    blocked.push({
      check: "healthy grants",
      reason: "the staged test worker has no Accessibility grant on this Mac",
    });
  else
    check(
      "healthy: Accessibility confirmed by a real AX read of the Dock",
      ax.status === "ok" && Number(ax.detail?.dockItems) > 0,
      ax,
    );
  if (screen.detail?.stored !== true)
    blocked.push({
      check: "healthy capture",
      reason: "the staged test worker has no Screen Recording grant",
    });
  else
    check(
      "healthy: Screen Recording confirmed by a real capture",
      screen.status === "ok" && screen.detail?.captureAttempted === true,
      screen,
    );
  const rules = find(healthy.report, "consent");
  check(
    "healthy: app rules are reported as information with settings.enforced",
    rules?.status === "info" &&
      typeof rules.detail?.enforced === "boolean" &&
      rules.detail?.testMode === true &&
      /settings\.enforced (true|false)/.test(rules.summary),
    rules,
  );
  check(
    "healthy: optional parts absent in a fresh HOME are informational, not degraded",
    ["browsers", "gateway", "clients", "skill"].every((id) =>
      ["info", "skip", "ok"].includes(find(healthy.report, id).status),
    ),
    ["browsers", "gateway", "clients", "skill"].map((id) =>
      find(healthy.report, id),
    ),
  );
  check(
    "healthy: exit 0 and status ok (or the grants above were blocked)",
    blocked.length
      ? healthy.exit === 1
      : healthy.exit === 0 &&
          healthy.report.status === "ok" &&
          healthy.report.exitCode === 0,
    { exit: healthy.exit, status: healthy.report.status },
  );

  // ------------------------------------------------------------- passive
  const passive = await doctor("passive", ["--passive", "--no-launch"], {
    MACOS_COMPUTER_USE_APP_PATH: app,
    MACOS_COMPUTER_USE_SOCKET_PATH: healthySocket,
  });
  check(
    "passive: reaches the running worker without launching, no AX read and no capture",
    find(passive.report, "worker").detail?.launched === false &&
      find(passive.report, "screen_recording").detail?.captureAttempted ===
        false &&
      find(passive.report, "accessibility").detail?.dockItems === undefined,
    [
      find(passive.report, "worker"),
      find(passive.report, "accessibility"),
      find(passive.report, "screen_recording"),
    ],
  );

  // ------------------------------------------------------------- worker down
  const down = await doctor("worker-down", ["--no-launch"], {
    MACOS_COMPUTER_USE_APP_PATH: app,
    MACOS_COMPUTER_USE_SOCKET_PATH: unusedSocket,
  });
  check(
    "worker down: exit 2 (unreachable), worker check fails, grant checks skipped",
    down.exit === 2 &&
      down.report.status === "unreachable" &&
      find(down.report, "worker").status === "fail" &&
      find(down.report, "worker").detail?.code === "worker_not_running" &&
      find(down.report, "accessibility").status === "skip" &&
      !existsSync(unusedSocket),
    find(down.report, "worker"),
  );

  // ------------------------------------------------------------- app missing
  const missing = await doctor("app-missing", [], {
    MACOS_COMPUTER_USE_APP_PATH: resolve(
      home,
      "nowhere/macOS Computer Use Worker.app",
    ),
    MACOS_COMPUTER_USE_SOCKET_PATH: unusedSocket,
  });
  check(
    "app missing: exit 2, nothing launched",
    missing.exit === 2 &&
      find(missing.report, "app").status === "fail" &&
      find(missing.report, "worker").detail?.launched === false,
    [find(missing.report, "app"), find(missing.report, "worker")],
  );

  // ------------------------------------------------------------- missing grants (simulated)
  // The granted test worker, launched like NativeWorker launches it (LaunchServices, no
  // activation, test-only grants on a private socket) plus the simulation flag, which the worker
  // honors only in that test mode.
  if (productRuntime() === "rust") {
    const simulated = productLaunch(root, "cli", {
      ...process.env,
      MACOS_COMPUTER_USE_APP_PATH: app,
      MACOS_COMPUTER_USE_SOCKET_PATH: simulatedSocket,
      MACOS_COMPUTER_USE_E2E_SIMULATE_MISSING_GRANTS: "1",
    });
    const daemon = spawn(
      simulated.command,
      ["worker-daemon", simulatedSocket],
      {
        env: simulated.env,
        detached: true,
        stdio: "ignore",
      },
    );
    await new Promise<void>((resolve, reject) => {
      daemon.once("spawn", resolve);
      daemon.once("error", reject);
    });
    daemon.unref();
  } else {
    execFileSync("open", [
      "-g",
      "-n",
      app,
      "--args",
      "--daemon",
      simulatedSocket,
      "--e2e-test-grants",
      "--e2e-simulate-missing-grants",
      ...activityArgs(),
    ]);
  }
  const deadline = Date.now() + 10000;
  while (
    Date.now() < deadline &&
    !(await query(simulatedSocket, "permissions").then(
      () => true,
      () => false,
    ))
  )
    await Bun.sleep(100);
  const noGrants = await doctor("missing-grants", ["--no-launch"], {
    MACOS_COMPUTER_USE_APP_PATH: app,
    MACOS_COMPUTER_USE_SOCKET_PATH: simulatedSocket,
  });
  const noAx = find(noGrants.report, "accessibility");
  const noScreen = find(noGrants.report, "screen_recording");
  check(
    "missing grants: worker reachable, Accessibility and Screen Recording fail, exit 1 (degraded)",
    noGrants.exit === 1 &&
      noGrants.report.status === "degraded" &&
      find(noGrants.report, "worker").status !== "fail" &&
      noAx.status === "fail" &&
      noAx.detail?.trusted === false &&
      noScreen.status === "fail" &&
      noAx.detail?.simulated === true &&
      /simulated/.test(noAx.summary),
    [find(noGrants.report, "worker"), noAx, noScreen],
  );
  check(
    "missing grants: no capture attempted (macOS would prompt)",
    noScreen.detail?.captureAttempted === false,
    noScreen,
  );
  check(
    "missing grants: the simulation needs no other identity (app and signature still ok)",
    find(noGrants.report, "app").status === "ok" &&
      find(noGrants.report, "signature").status === "ok",
    [find(noGrants.report, "app"), find(noGrants.report, "signature")],
  );

  // ------------------------------------------------------------- human output
  const humanLaunch = productLaunch(root, "cli", {
    PATH: process.env.PATH ?? "",
    HOME: home,
    MACOS_COMPUTER_USE_APP_PATH: app,
    MACOS_COMPUTER_USE_SOCKET_PATH: healthySocket,
    MACOS_COMPUTER_USE_GATEWAY_DIR: resolve(home, "gateway"),
    ...testWorkerEnv,
  });
  const text = Bun.spawnSync(
    [humanLaunch.command, ...humanLaunch.args, "doctor", "--no-launch"],
    {
      cwd: root,
      env: humanLaunch.env,
    },
  );
  const human = text.stdout.toString();
  await writeFile(resolve(directory, "healthy.txt"), human);
  check(
    "human output lists every check and the exit status",
    /Worker app/.test(human) &&
      /Status: (ok|degraded) \(exit [01]\)/.test(human),
    human,
  );
  check(
    "human output has the installation row",
    /Installation/.test(human),
    human,
  );
} finally {
  await cleanup();
  const seen = await watch.stop();
  await writeFile(
    resolve(directory, "prompt-watch.json"),
    `${JSON.stringify(seen, null, 2)}\n`,
  );
  check("the screen watcher ran for the whole suite", seen.started);
  check(
    "no permission, security or Gatekeeper window appeared (system agents from ProtectedSystemUI)",
    seen.prompts.length === 0,
    seen.prompts,
  );
  check(
    "the worker opened no setup or helper window (below the menu bar, 300×200 or larger)",
    seen.setupWindows.length === 0,
    seen.setupWindows,
  );
  check(
    "the worker never became the frontmost app",
    seen.frontmost.length === 0,
    seen.frontmost,
  );
  try {
    const focus = assertUserFocusKept(focusAtStart, "doctor suite");
    check("the user's frontmost app was not taken by a test app", true, focus);
  } catch (error) {
    check(
      "the user's frontmost app was not taken by a test app",
      false,
      String(error),
    );
  }
  await rm(home, { recursive: true, force: true });
}

const failed = checks.filter((item) => !item.passed);
const result = {
  suite: "doctor",
  startedAt: new Date(started).toISOString(),
  durationMs: Date.now() - started,
  app,
  passed: checks.length - failed.length,
  failed: failed.length,
  blocked,
  checks,
};
await writeFile(
  resolve(directory, "result.json"),
  `${JSON.stringify(result, null, 2)}\n`,
);
console.error(
  `${result.passed}/${checks.length} passed, ${blocked.length} blocked · ${directory}/result.json`,
);
if (failed.length) process.exitCode = 1;
