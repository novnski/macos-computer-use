import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { constants, tmpdir } from "node:os";
import { isAbsolute, resolve } from "node:path";
import { type BackgroundApp, launchInBackground } from "../e2e/focus-guard.js";
import {
  type Box,
  compileMarksFixture,
  intersects,
  planPhysicalMarksPlacement,
  readMarksWindowOrder,
  type WindowOrder,
} from "../e2e/marks-physical-placement.js";
import { signForTests } from "../e2e/sign.js";
import { allSuites } from "./vm-e2e-suites.js";
import {
  retireMarksChildFixtures,
  snapshotMarksChild,
  startMarksChild,
  verifiedExecutable,
} from "./vm-marks-child.js";
import {
  boundedSuiteCommand,
  suiteTimeoutSeconds,
} from "./vm-suite-timeout.js";

const sentinelBundle =
  "dev.novnski.macos-computer-use.fixture.marks-foreground";
const isMarks = (name: string) => name === "marks" || name === "marks-electron";

// Host-safe command rendering. Only the two existing marks suites get the foreground prelude.
export function marksAwareSuiteLine(
  name: string,
  command: string,
  logs: string,
  privatePolicy: boolean,
) {
  const prefix =
    privatePolicy &&
    ["native-actions", "system-ui", "agent-desk-guard"].includes(name)
      ? `MACOS_COMPUTER_USE_FOREGROUND_POLICY_FILE="$mcu_fg_dir/${name}.json" `
      : "";
  const run = isMarks(name)
    ? `bun scripts/vm-marks-foreground.ts ${name} ${suiteTimeoutSeconds(name)} ${logs}/${name}-foreground.json`
    : boundedSuiteCommand(name, command, prefix);
  return `open -a Terminal; sleep 1; start=$(date +%s); ${run} > ${logs}/${name}.log 2>&1; echo "${name} $? $(( $(date +%s) - start ))" >> ${logs}/exits.txt`;
}

// The existing host interruption sweep still owns its process list. Give an active marks
// supervisor from that exact runner tree time to stop its child and restore its native baseline.
export const marksSupervisorGrace = `
mcu_marks_grace=1
for pid in \${(z)all}; do
  if [[ "$(ps -p "$pid" -o command= 2>/dev/null)" == *"scripts/vm-marks-foreground.ts "* ]]; then
    mcu_marks_grace=6
    break
  fi
done`;

type Sentinel = {
  nonce: string;
  pid: number;
  originalPid: number;
  windowId?: number;
  bounds?: Box;
  phase: string;
  activationPrepared: boolean;
  restoreAttempts: number;
};

const samePoint = (a: WindowOrder["pointer"], b: WindowOrder["pointer"]) =>
  a.x === b.x && a.y === b.y;
const sameFrame = (a: Box, b: Box) =>
  a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height;

function frameChanges(before: WindowOrder, after: WindowOrder) {
  const index = new Map(
    after.windows.map((window) => [`${window.pid}:${window.id}`, window]),
  );
  return before.windows.flatMap((window) => {
    const actual = index.get(`${window.pid}:${window.id}`);
    return actual && sameFrame(window.bounds, actual.bounds)
      ? []
      : [{ before: window, after: actual }];
  });
}

function activationSample(
  order: WindowOrder,
  pid: number,
  windowId: number,
  elapsedMs: number,
) {
  const visible = order.screens[0]?.visible;
  const sentinelIndex = order.windows.findIndex(
    (window) => window.pid === pid && window.id === windowId,
  );
  const firstOpaque = order.windows.find((window) => window.alpha > 0.5);
  const firstOpaqueInVisible =
    visible &&
    order.windows.find(
      (window) => window.alpha > 0.5 && intersects(window.bounds, visible),
    );
  return {
    elapsedMs: Math.round(elapsedMs),
    frontmostPid: order.frontmostPid,
    frontmostBundleId: order.frontmostBundleId,
    pointer: order.pointer,
    visible: visible ?? null,
    foregroundMatches: order.frontmostPid === pid,
    firstOpaqueMatches: firstOpaque?.id === windowId,
    firstOpaque: firstOpaque ?? null,
    firstOpaqueInVisible: firstOpaqueInVisible ?? null,
    sentinelIndex,
    sentinel: order.windows[sentinelIndex] ?? null,
    normalWindowCount: order.windows.length,
    firstNormalWindows: order.windows.slice(0, 8),
  };
}

async function wait<T>(
  read: () => T | Promise<T>,
  accept: (value: T) => boolean,
  milliseconds: number,
  interrupt: () => void = () => {},
) {
  const deadline = performance.now() + milliseconds;
  while (performance.now() < deadline) {
    interrupt();
    const value = await read();
    if (accept(value)) return value;
    await Bun.sleep(50);
  }
  return undefined;
}

async function buildSentinel(root: string, scratch: string, log: string) {
  const app = resolve(scratch, "Marks VM Foreground.app");
  const contents = resolve(app, "Contents");
  const executable = resolve(contents, "MacOS/marks-foreground");
  await mkdir(resolve(contents, "MacOS"), { recursive: true });
  await writeFile(
    resolve(contents, "Info.plist"),
    `<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>${sentinelBundle}</string><key>CFBundleName</key><string>Marks VM Foreground</string><key>CFBundleExecutable</key><string>marks-foreground</string><key>CFBundlePackageType</key><string>APPL</string></dict></plist>`,
  );
  const compiled = spawnSync(
    "xcrun",
    [
      "swiftc",
      "-swift-version",
      "5",
      "-framework",
      "AppKit",
      "e2e/MarksForegroundSentinel.swift",
      "-o",
      executable,
    ],
    { cwd: root, encoding: "utf8", timeout: 30_000 },
  );
  await writeFile(log, (compiled.stdout ?? "") + (compiled.stderr ?? ""));
  assert.equal(
    compiled.status,
    0,
    `compile owned foreground sentinel; see ${log}`,
  );
  signForTests(app);
  return { app, executable };
}

async function main() {
  const [name, seconds, requested, ...extra] = process.argv.slice(2);
  const limit = Number(seconds);
  const artifactRoot = process.env.MCU_VM_E2E_ARTIFACTS;
  assert.ok(
    isMarks(name) &&
      !extra.length &&
      Number.isSafeInteger(limit) &&
      limit >= 1 &&
      limit <= 14_400,
  );
  assert.equal(
    process.env.MACOS_COMPUTER_USE_E2E_VM,
    "1",
    "marks foreground supervisor is guest-only",
  );
  assert.equal(
    execFileSync("/usr/sbin/sysctl", ["-n", "kern.hv_vmm_present"], {
      encoding: "utf8",
    }).trim(),
    "1",
    "actual VM required",
  );
  assert.ok(artifactRoot && requested && isAbsolute(requested));
  const resultPath = resolve(artifactRoot, `${name}-foreground.json`);
  assert.equal(
    resolve(requested),
    resultPath,
    "use the runner's owned exchange artifact path",
  );
  const nativePath = resolve(artifactRoot, `${name}-foreground.sentinel.json`);
  const root = resolve(import.meta.dir, "..");
  const nonce = randomUUID();
  const report: Record<string, unknown> = {
    suite: name,
    nonce,
    phase: "starting",
    childTimeoutSeconds: limit,
    supervisorPid: process.pid,
  };
  const checkpoint = async (
    phase: string,
    fields: Record<string, unknown> = {},
  ) => {
    Object.assign(report, { phase, at: new Date().toISOString() }, fields);
    const temporary = `${resultPath}.${nonce}.tmp`;
    await writeFile(temporary, JSON.stringify(report, null, 2), {
      mode: 0o600,
    });
    await rename(temporary, resultPath);
  };
  await checkpoint("starting");
  const scratch = await realpath(
    await mkdtemp(resolve(tmpdir(), "mcu-marks-foreground-")),
  );
  const commandPath = resolve(scratch, "command");
  const probe = resolve(scratch, "window-order");
  const order = () => readMarksWindowOrder(probe);
  let before: WindowOrder | undefined;
  let app: BackgroundApp | undefined;
  let executable: string | undefined;
  let launchRequested = false;
  let interrupted: NodeJS.Signals | undefined;
  let childSession: ReturnType<typeof startMarksChild> | undefined;
  let childExit = 1;
  let childBaseline: Awaited<ReturnType<typeof snapshotMarksChild>> | undefined;
  const interrupt = () => {
    if (interrupted)
      throw new Error(`marks supervisor interrupted by ${interrupted}`);
  };
  const handlers = (["SIGTERM", "SIGINT", "SIGHUP"] as const).map((signal) => ({
    signal,
    handler: () => {
      if (interrupted) return;
      interrupted = signal;
      childSession?.interrupt(signal);
    },
  }));
  for (const { signal, handler } of handlers) process.on(signal, handler);
  const readNative = async () => {
    try {
      const state = JSON.parse(await readFile(nativePath, "utf8")) as Sentinel;
      return state.nonce === nonce ? state : undefined;
    } catch {
      return undefined;
    }
  };
  const send = async (action: "prepare" | "restore") => {
    const next = `${commandPath}.${action}.next`;
    await writeFile(next, `${nonce}:${action}`, { mode: 0o600, flag: "wx" });
    if (action === "prepare") interrupt();
    await rename(next, commandPath);
  };
  try {
    await compileMarksFixture(root, probe, `${resultPath}.compile-probe.log`);
    signForTests(probe);
    const built = await buildSentinel(
      root,
      scratch,
      `${resultPath}.compile-sentinel.log`,
    );
    executable = built.executable;
    before = order();
    assert.equal(
      before.screens.length,
      1,
      "marks requires one existing primary display",
    );
    assert.equal(
      before.frontmostBundleId,
      "com.apple.Terminal",
      "the runner's Terminal must own the initial foreground",
    );
    interrupt();
    await checkpoint("before-launch", { before });
    interrupt();
    launchRequested = true;
    app = await launchInBackground(
      built.app,
      [
        "--marks-vm-foreground",
        nativePath,
        commandPath,
        nonce,
        String(before.frontmostPid),
        String(process.pid),
        String(limit + 30),
      ],
      async () => (await readNative())?.pid,
      8000,
    );
    const owned = app;
    const ready = await readNative();
    assert.ok(
      ready?.phase === "ready" &&
        ready.pid === owned.pid &&
        ready.originalPid === before.frontmostPid &&
        ready.windowId &&
        ready.bounds,
    );
    assert.ok(
      verifiedExecutable(owned.pid, built.executable),
      "verify the exact owned sentinel executable",
    );
    const hidden = await wait(
      order,
      (value) =>
        value.windows.some(
          (window) =>
            window.id === ready.windowId &&
            window.pid === owned.pid &&
            window.alpha < 0.01,
        ),
      2000,
      interrupt,
    );
    assert.ok(hidden, "WindowServer must publish the invisible owned sentinel");
    assert.equal(
      hidden.frontmostPid,
      before.frontmostPid,
      "background launch kept the original foreground",
    );
    assert.ok(
      samePoint(hidden.pointer, before.pointer),
      "background launch kept the real pointer",
    );
    assert.deepEqual(
      frameChanges(before, hidden),
      [],
      "background launch did not move other windows",
    );
    await checkpoint("invisible", { ready, hidden });
    interrupt();
    await send("prepare");
    assert.ok(
      await wait(
        readNative,
        (value) => value?.phase === "activation-prepared",
        1500,
        interrupt,
      ),
      "owned sentinel prepared activation",
    );
    interrupt();
    const activationRequest = JSON.parse(
      execFileSync(
        built.executable,
        [
          "--activate-owned-sentinel",
          nativePath,
          commandPath,
          nonce,
          String(before.frontmostPid),
          String(owned.pid),
        ],
        { encoding: "utf8", timeout: 2000 },
      ),
    ) as { attempts: number; targetPid: number };
    await checkpoint("activation-dispatched", { activationRequest });
    assert.equal(activationRequest.attempts, 1);
    assert.equal(activationRequest.targetPid, owned.pid);
    const activationStarted = performance.now();
    const sentinelWindowId = ready.windowId;
    type Sample = ReturnType<typeof activationSample>;
    const activationReadback: {
      sampleCount: number;
      first?: Sample;
      last?: Sample;
      firstForeground?: Sample;
      firstTopWindow?: Sample;
    } = { sampleCount: 0 };
    const foreground = await wait(
      () => {
        const value = order();
        const sample = activationSample(
          value,
          owned.pid,
          sentinelWindowId,
          performance.now() - activationStarted,
        );
        activationReadback.sampleCount++;
        activationReadback.first ??= sample;
        activationReadback.last = sample;
        if (sample.foregroundMatches)
          activationReadback.firstForeground ??= sample;
        if (sample.firstOpaqueMatches)
          activationReadback.firstTopWindow ??= sample;
        return value;
      },
      (value) =>
        value.frontmostPid === owned.pid &&
        value.windows.find((window) => window.alpha > 0.5)?.id ===
          ready.windowId,
      2500,
      interrupt,
    );
    if (!foreground) {
      await checkpoint("activation-timeout", {
        activationReadback,
        activationNative: (await readNative()) ?? null,
      });
    }
    assert.ok(
      foreground,
      "the owned sentinel must be foreground and first opaque normal window",
    );
    assert.equal(foreground.frontmostBundleId, sentinelBundle);
    assert.deepEqual(
      foreground.screens,
      before.screens,
      "activation kept the physical display",
    );
    const visible = foreground.windows.find(
      (window) => window.id === ready.windowId && window.pid === owned.pid,
    );
    assert.ok(
      visible &&
        visible.alpha > 0.99 &&
        sameFrame(visible.bounds, ready.bounds),
      "exact native sentinel window and frame",
    );
    assert.ok(
      visible.bounds.width <= 400 && visible.bounds.height <= 260,
      "small sentinel frame",
    );
    const activated = await readNative();
    assert.equal(
      activated?.phase,
      "active",
      "owned sentinel observed its activation",
    );
    assert.ok(
      samePoint(foreground.pointer, before.pointer),
      "activation kept the real pointer",
    );
    assert.deepEqual(
      frameChanges(before, foreground),
      [],
      "activation did not move other windows",
    );
    const placements = {
      board: planPhysicalMarksPlacement(
        foreground,
        { width: 860, height: 572 },
        50,
      ),
      electron: planPhysicalMarksPlacement(foreground, {
        width: 900,
        height: 620,
      }),
    };
    await checkpoint("ready-for-child", { foreground, placements, activated });
    interrupt();
    childBaseline = await snapshotMarksChild(root);
    const preChild = order();
    assert.equal(
      preChild.frontmostPid,
      owned.pid,
      "sentinel still owns foreground at child launch",
    );
    assert.ok(
      samePoint(preChild.pointer, before.pointer),
      "pointer still matches the original baseline",
    );
    interrupt();
    childSession = startMarksChild(root, allSuites[name], limit);
    await checkpoint("child-running", { childPid: childSession.pid });
    const { code, timedOut, failure: childFailure } = await childSession.result;
    childSession = undefined;
    childExit = code;
    const afterChild = order();
    const changes = frameChanges(before, afterChild);
    await checkpoint("child-exited", {
      childExit,
      timedOut,
      childFailure,
      interrupted,
      afterChild,
      changes,
    });
    if (timedOut)
      console.log(
        JSON.stringify({
          outcome: "failed",
          failure: `suite_timeout: ${name}`,
          suiteTimeout: { suite: name, seconds: limit },
        }),
      );
    assert.equal(
      afterChild.frontmostPid,
      owned.pid,
      "child kept the sentinel foreground",
    );
    assert.ok(
      samePoint(afterChild.pointer, before.pointer),
      "child kept the real pointer",
    );
    assert.deepEqual(changes, [], "child did not move unrelated windows");
    interrupt();
  } catch (failure) {
    await checkpoint("failed", {
      failure: String(failure),
      interrupted,
      childExit,
    });
    if (childExit === 0) childExit = 1;
  } finally {
    const cleanupFailures: string[] = [];
    const retain = async (
      phase: string,
      fields: Record<string, unknown> = {},
    ) => {
      try {
        await checkpoint(phase, fields);
      } catch (failure) {
        cleanupFailures.push(String(failure));
      }
    };
    if (childSession) {
      childSession.interrupt("SIGTERM");
      await retain("interrupted-child-ended", {
        forcedChild: await childSession.result,
      });
      childSession = undefined;
    }
    if (childBaseline) {
      try {
        const fixtureCleanup = await retireMarksChildFixtures(
          root,
          name,
          childBaseline,
        );
        await retain("child-fixtures-ended", { fixtureCleanup });
        assert.deepEqual(
          fixtureCleanup.remaining,
          [],
          "owned child fixtures exited",
        );
        if (fixtureCleanup.owned.length && childExit === 0)
          cleanupFailures.push(
            "Successful marks child left owned fixture processes",
          );
      } catch (failure) {
        cleanupFailures.push(String(failure));
      }
    }
    try {
      if (launchRequested && before) {
        await retain("restoring", { interrupted, childExit });
        await send("restore");
        const receipt = await wait(
          readNative,
          (value) =>
            value?.phase === "restored" || value?.phase === "restore-failed",
          3000,
        );
        await retain("restore-receipt", { receipt });
        const ownedPid = app?.pid ?? receipt?.pid;
        if (ownedPid && executable) {
          const path = executable;
          const gone = () => !verifiedExecutable(ownedPid, path);
          if (
            !(await wait(gone, Boolean, 600)) &&
            verifiedExecutable(ownedPid, path)
          )
            process.kill(ownedPid, "SIGTERM");
          assert.ok(await wait(gone, Boolean, 600), "owned sentinel exited");
        }
        assert.ok(
          receipt?.phase === "restored",
          "native original foreground restoration receipt",
        );
        assert.equal(receipt?.originalPid, before.frontmostPid);
        assert.ok(
          receipt.restoreAttempts <= 1,
          "at most one restoration attempt",
        );
        const restored = order();
        const changes = frameChanges(before, restored);
        await retain("restored", { restored, restoreFrameChanges: changes });
        assert.equal(restored.frontmostPid, before.frontmostPid);
        assert.equal(restored.frontmostBundleId, before.frontmostBundleId);
        assert.deepEqual(
          restored.screens,
          before.screens,
          "restoration kept the physical display",
        );
        assert.ok(
          samePoint(restored.pointer, before.pointer),
          "restoration kept the real pointer",
        );
        assert.deepEqual(changes, [], "restoration preserved unrelated frames");
        assert.ok(
          !restored.windows.some((window) => window.pid === receipt.pid),
          "no sentinel window remains",
        );
      }
      await rm(scratch, { recursive: true, force: true });
    } catch (failure) {
      cleanupFailures.push(String(failure));
      // Leave private control files available for the native parent-loss watchdog.
    } finally {
      for (const { signal, handler } of handlers) process.off(signal, handler);
      if (cleanupFailures.length && childExit === 0) childExit = 1;
      await checkpoint("finished", { childExit, interrupted, cleanupFailures });
    }
  }
  console.log(
    JSON.stringify({ marksForeground: resultPath, childExit, interrupted }),
  );
  process.exit(interrupted ? 128 + constants.signals[interrupted] : childExit);
}

if (import.meta.main) await main();
