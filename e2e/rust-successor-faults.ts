// RM-039C paired-read failure contract. Run only through scripts/vm-e2e.ts in a test VM.
import assert from "node:assert/strict";
import {
  type ChildProcessWithoutNullStreams,
  execFileSync,
  spawn,
} from "node:child_process";
import { existsSync } from "node:fs";
import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import {
  assertUserFocusKept,
  type BackgroundApp,
  frontmostApp,
  launchInBackground,
} from "./focus-guard.js";
import {
  eventually,
  processEnv,
  resultText,
  type TraceEvent,
} from "./rust-action-settle-helpers.js";
import {
  appBinary,
  migrationProbeEnvironment,
  privateEngineEnvironment,
} from "./rust-environment.js";
import { rustObservation } from "./rust-observation-result.js";
import {
  assertSettledRecovery,
  stallRecorded,
  waitForQuiet,
} from "./rust-successor-settle.js";
import { signForTests } from "./sign.js";

const root = resolve(import.meta.dir, "..");
const artifact = resolve(root, `artifacts/rust-successor-faults-${Date.now()}`);
const privateDirectory = resolve(artifact, "private");
const fixtureDirectory = resolve(artifact, "Rust Successor Fault Fixture.app");
const fixtureBinary = resolve(
  fixtureDirectory,
  "Contents/MacOS/successor-fault-fixture",
);
const bundleId = "dev.novnski.macos-computer-use.fixture.successor-faults";
const socketPath = resolve(privateDirectory, "engine.sock");
const readyPath = resolve(privateDirectory, "ready");
const stopPath = resolve(privateDirectory, "stop");
const tracePath = resolve(privateDirectory, "app-trace.jsonl");
const modes = ["first_fail", "later_fail", "partial", "cap"] as const;
type Mode = (typeof modes)[number];
type FixtureState = {
  pid: number;
  active: boolean;
  mode: string;
  pressCount: number;
  rootReads: number;
  childReads: number;
  completedPasses: number;
  firstPassAtMs: number;
  rootFaultAtMs: number;
  generation: number;
  uptimeMs: number;
  lastStallAtMs: number;
  lastStallMs: number;
  maxStallMs: number;
  stallCount: number;
  stallTotalMs: number;
  maxWriteMs: number;
};
type Element = {
  id: string;
  identifier?: string;
  value?: string;
  text?: string;
};
type Observation = {
  app: { pid: number; active: boolean };
  observationId: string;
  elements: Element[];
  truncated: boolean;
  appUnresponsive?: { timedOutReads: number; stopped: boolean };
};
type Action = {
  dispatched: boolean;
  requiresObservation: boolean;
  observationId?: string;
  elements?: Element[];
  effect?: { kind: string; settled: boolean; settleMs: number };
  postReadError?: string;
};
const statePath = (mode: Mode) => resolve(privateDirectory, `${mode}.json`);
const readState = async (mode: Mode): Promise<FixtureState> =>
  JSON.parse(await readFile(statePath(mode), "utf8"));
const shape = (action: Action) => ({
  dispatched: action.dispatched,
  requiresObservation: action.requiresObservation,
  hasObservationId: action.observationId !== undefined,
  elementCount: action.elements?.length,
  effect: action.effect,
  postReadError: action.postReadError,
});

await mkdir(resolve(fixtureDirectory, "Contents/MacOS"), { recursive: true });
await mkdir(privateDirectory, { recursive: true, mode: 0o700 });
await chmod(privateDirectory, 0o700);
execFileSync(
  "xcrun",
  [
    "swiftc",
    "-swift-version",
    "5",
    "-framework",
    "AppKit",
    "e2e/RustSuccessorFaultFixture.swift",
    "-o",
    fixtureBinary,
  ],
  { cwd: root, stdio: "inherit" },
);
await writeFile(
  resolve(fixtureDirectory, "Contents/Info.plist"),
  `<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>${bundleId}</string><key>CFBundleName</key><string>Rust Successor Fault Fixture</string><key>CFBundleExecutable</key><string>successor-fault-fixture</string><key>CFBundlePackageType</key><string>APPL</string></dict></plist>`,
);
signForTests(fixtureDirectory);

const userFront = frontmostApp();
const client = new Client({ name: "rust-successor-faults-e2e", version: "1" });
const transport = new StdioClientTransport({
  command: resolve(root, "dist/mcu-server"),
  env: migrationProbeEnvironment({
    ...processEnv(),
    MACOS_COMPUTER_USE_RUST_CONNECTED_SERVER: "1",
    MACOS_COMPUTER_USE_ENGINE_SOCKET: socketPath,
    MACOS_COMPUTER_USE_ENGINE_SESSION_ID: "rust-successor-faults-session",
    MACOS_COMPUTER_USE_LOG_STDERR: "0",
    MACOS_COMPUTER_USE_RUN_ID: "rust-successor-faults-e2e",
    MACOS_COMPUTER_USE_SUITE: "rust-successor-faults",
    MACOS_COMPUTER_USE_TASK_ID: "paired-read-failure-contract",
    MACOS_COMPUTER_USE_EPISODE_ID: "single",
  }),
  stderr: "pipe",
});
let serverStderr = "";
let hostStderr = "";
let host: ChildProcessWithoutNullStreams | undefined;
const fixtures = new Map<Mode, BackgroundApp>();
let failure: unknown;
const regressions: string[] = [];
const scenarios: Record<string, unknown>[] = [];
const check = (label: string, assertion: () => void) => {
  try {
    assertion();
  } catch {
    regressions.push(label);
  }
};
const stopFixture = async (mode: Mode, fixture: BackgroundApp) => {
  fixture.kill();
  await Promise.race([
    fixture.exited,
    new Promise((resolveWait) => setTimeout(resolveWait, 5_000)),
  ]);
  try {
    process.kill(fixture.pid, 0);
    process.kill(fixture.pid, "SIGKILL");
  } catch {
    /* exited */
  }
  await eventually(
    async () => {
      try {
        process.kill(fixture.pid, 0);
        return false;
      } catch {
        return true;
      }
    },
    Boolean,
    `${mode} fixture exit`,
    5_000,
  );
};

try {
  // The engine host snapshots Launch Services state at startup; launch every fixture first.
  for (const mode of modes) {
    const launched = await launchInBackground(
      fixtureDirectory,
      [statePath(mode), mode],
      async () =>
        existsSync(statePath(mode)) ? (await readState(mode)).pid : undefined,
    );
    fixtures.set(mode, launched);
  }
  host = spawn(appBinary(root), ["--engine-host"], {
    cwd: root,
    env: privateEngineEnvironment(
      root,
      {
        ...processEnv(),
        MACOS_COMPUTER_USE_RUST_APP_PREVIEW: "1",
        MACOS_COMPUTER_USE_ENGINE_SOCKET: socketPath,
        MACOS_COMPUTER_USE_READY_FILE: readyPath,
        MACOS_COMPUTER_USE_STOP_FILE: stopPath,
        MACOS_COMPUTER_USE_TRACE_FILE: tracePath,
        MACOS_COMPUTER_USE_LOG_STDERR: "0",
      },
      "engine-host",
    ),
    stdio: ["pipe", "pipe", "pipe"],
  });
  host.stderr.on("data", (chunk) => {
    hostStderr += String(chunk);
  });
  transport.stderr?.on("data", (chunk) => {
    serverStderr += String(chunk);
  });
  await eventually(
    async () => existsSync(readyPath) && existsSync(socketPath),
    Boolean,
    "engine host readiness",
  );
  await client.connect(transport);
  execFileSync("open", ["-b", userFront.bundleId]);
  await eventually(
    async () => frontmostApp(),
    (front) => front.pid === userFront.pid,
    "stable user foreground",
  );

  const observe = async (pid: number, limit = 80): Promise<Observation> => {
    const response = await client.callTool(
      {
        name: "mcu_rust_observe",
        arguments: { app: String(pid), limit, max_depth: 10 },
      },
      { timeout: 30_000 },
    );
    assert.equal(response.isError, false, resultText(response));
    return rustObservation<Observation>(response);
  };
  const waitForFixtureQuiet = (mode: Mode) =>
    waitForQuiet(() => readState(mode));
  const press = (observationId: string, elementId: string) =>
    client.callTool(
      {
        name: "mcu_rust_press",
        arguments: { observation_id: observationId, element_id: elementId },
      },
      { timeout: 30_000 },
    );

  for (const mode of modes) {
    const fixture = fixtures.get(mode);
    assert.ok(fixture, `${mode} fixture started before host`);
    try {
      assert.equal(
        (await readState(mode)).mode,
        mode,
        `${mode} armed before observe`,
      );
      assert.equal((await readState(mode)).pressCount, 0);
      if (mode === "first_fail") {
        const ordinaryCap = await observe(fixture.pid, 2);
        assert.equal(ordinaryCap.app.pid, fixture.pid);
        assert.equal(
          ordinaryCap.truncated,
          true,
          "ordinary limit truncates rows",
        );
        assert.equal(
          ordinaryCap.appUnresponsive,
          undefined,
          "ordinary limit is not a failed AX read",
        );
      }
      const initial = await observe(fixture.pid);
      assert.equal(initial.app.pid, fixture.pid);
      assert.equal(initial.app.active, false);
      assert.equal(initial.appUnresponsive, undefined);
      assert.equal(initial.truncated, false);
      const target = initial.elements.find(
        (element) => element.identifier === "rust.successor.press",
      );
      assert.ok(target?.id, `${mode}: press target observed`);
      const before = await readState(mode);
      assert.equal(before.pressCount, 0);
      const started = performance.now();
      const response = await press(initial.observationId, target.id);
      const wallMs = Math.round(performance.now() - started);
      assert.equal(response.isError, false, resultText(response));
      const action = JSON.parse(resultText(response)) as Action;
      const delivered = await readState(mode);
      assert.equal(delivered.pressCount, 1, `${mode}: one native AXPress`);
      assert.equal(delivered.active, false, `${mode}: background fixture`);
      assert.ok(wallMs < 20_000, `${mode}: action wall bound ${wallMs}ms`);
      if (mode === "first_fail")
        check(`${mode}: root read fault reached`, () =>
          assert.ok(delivered.rootReads >= 1),
        );
      if (mode === "later_fail") {
        check(`${mode}: complete first traversal before fault`, () =>
          assert.ok(delivered.completedPasses >= 1),
        );
        check(`${mode}: later root fault after 650 ms quiet`, () => {
          assert.ok(delivered.rootReads >= 2);
          assert.ok(delivered.rootFaultAtMs > delivered.firstPassAtMs);
          assert.ok(delivered.rootFaultAtMs - delivered.firstPassAtMs >= 550);
        });
      }
      if (mode === "partial")
        check(`${mode}: trailing child fault reached`, () =>
          assert.ok(delivered.childReads >= 1),
        );
      if (mode === "cap")
        check(`${mode}: multiple healthy reads`, () =>
          assert.ok(delivered.rootReads >= 2),
        );

      check(`${mode}: dispatched`, () => assert.equal(action.dispatched, true));
      check(`${mode}: requires observation`, () =>
        assert.equal(action.requiresObservation, true),
      );
      check(`${mode}: no observation ID`, () =>
        assert.equal(action.observationId, undefined),
      );
      check(`${mode}: no elements`, () =>
        assert.equal(action.elements, undefined),
      );
      if (mode === "cap") {
        check(`${mode}: no post-read error`, () =>
          assert.equal(action.postReadError, undefined),
        );
        check(`${mode}: classified unsettled effect`, () => {
          assert.ok(action.effect);
          assert.ok(
            action.effect.kind === "changed" ||
              action.effect.kind === "unchanged",
          );
          assert.equal(action.effect?.settled, false);
        });
        await eventually(
          readState.bind(null, mode),
          (state) => state.generation === 1,
          `${mode} delayed mutation`,
          5_000,
        );
      } else {
        const expectedCode =
          mode === "first_fail"
            ? "app_unresponsive"
            : "successor_read_deadline";
        check(`${mode}: exact post-read error ${expectedCode}`, () =>
          assert.equal(action.postReadError, expectedCode),
        );
        check(`${mode}: no effect`, () =>
          assert.equal(action.effect, undefined),
        );
      }

      const replay = await press(initial.observationId, target.id);
      assert.equal(replay.isError, true, `${mode}: original ID replay refused`);
      assert.match(resultText(replay), /stale_observation/);
      assert.equal(
        (await readState(mode)).pressCount,
        1,
        `${mode}: replay sent no AXPress`,
      );
      await writeFile(`${statePath(mode)}.cmd`, "normal\n");
      await eventually(
        readState.bind(null, mode),
        (state) => state.mode === "normal",
        `${mode} clear acknowledgement`,
        15_000,
      );
      // The first full read after a hang can precede the stall, so drain before the real look.
      await observe(fixture.pid);
      const recoveryQuiet = await waitForFixtureQuiet(mode);
      const fresh = await observe(fixture.pid);
      assert.equal(fresh.app.pid, fixture.pid);
      const recoveryTarget = fresh.elements.find(
        (element) => element.identifier === "rust.successor.press",
      );
      assert.ok(recoveryTarget?.id, `${mode}: recovered target observed`);
      const beforeRecovery = await readState(mode);
      const recoveryStarted = performance.now();
      const recoveryResponse = await press(
        fresh.observationId,
        recoveryTarget.id,
      );
      const recoveryWallMs = Math.round(performance.now() - recoveryStarted);
      assert.equal(
        recoveryResponse.isError,
        false,
        resultText(recoveryResponse),
      );
      const recovery = JSON.parse(resultText(recoveryResponse)) as Action;
      const afterRecovery =
        recovery.effect?.settled === true
          ? await readState(mode)
          : await stallRecorded(() => readState(mode));
      assert.ok(
        recoveryWallMs < 6_000,
        `${mode}: recovery wall bound ${recoveryWallMs}ms`,
      );
      assert.equal(
        (await readState(mode)).pressCount,
        2,
        `${mode}: one recovery AXPress`,
      );
      assert.equal(
        (await readState(mode)).generation,
        2,
        `${mode}: recovery mutation`,
      );
      check(`${mode}: recovery observation`, () =>
        assertSettledRecovery(recovery),
      );
      scenarios.push({
        mode,
        first: shape(action),
        wallMs,
        rootReads: delivered.rootReads,
        childReads: delivered.childReads,
        completedPasses: delivered.completedPasses,
        laterQuietMs:
          mode === "later_fail"
            ? Math.round(delivered.rootFaultAtMs - delivered.firstPassAtMs)
            : undefined,
        staleReplay: true,
        recovery: shape(recovery),
        recoveryWallMs,
        recoveryHealth: {
          ...recoveryQuiet,
          stalledMs: Math.round(
            afterRecovery.stallTotalMs - beforeRecovery.stallTotalMs,
          ),
          stallsDuringRecovery:
            afterRecovery.stallCount - beforeRecovery.stallCount,
          lastStallMs: Math.round(afterRecovery.lastStallMs),
          maxStallMs: Math.round(afterRecovery.maxStallMs),
          maxWriteMs: Math.round(afterRecovery.maxWriteMs),
        },
        pressCount: (await readState(mode)).pressCount,
      });
      assertUserFocusKept(userFront, `${mode} paired-read fault`);
    } finally {
      await stopFixture(mode, fixture);
      fixtures.delete(mode);
    }
  }
  assert.equal(hostStderr, "", "engine host stderr quiet");
  assert.equal(serverStderr, "", "MCP server stderr quiet");
} catch (error) {
  failure = error;
} finally {
  await client.close().catch(() => {});
  if (host && host.exitCode === null) {
    await writeFile(stopPath, "stop\n").catch(() => {});
    await eventually(
      async () => host?.exitCode,
      (code) => code !== null,
      "engine host exit",
      5_000,
    ).catch(() => host?.kill("SIGTERM"));
  }
  for (const [mode, fixture] of fixtures) {
    await stopFixture(mode, fixture).catch(() => {});
    fixtures.delete(mode);
  }
  if (userFront.bundleId) execFileSync("open", ["-b", userFront.bundleId]);
}

if (host?.exitCode !== 0)
  regressions.push(`engine host exit ${String(host?.exitCode)}`);
if (existsSync(socketPath)) regressions.push("engine host socket remains");
let traceSpans = 0;
try {
  const trace = (await readFile(tracePath, "utf8"))
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as TraceEvent);
  const starts = trace.filter(
    (event) =>
      event.event === "span_start" &&
      event.fields?.operation === "engine.press",
  );
  traceSpans = starts.length;
  const presses = modes.flatMap((mode) => [
    { mode, phase: "initial" },
    { mode, phase: "stale replay" },
    { mode, phase: "recovery" },
  ]);
  check("one press trace per request", () =>
    assert.equal(starts.length, presses.length),
  );
  for (const [index, start] of starts.entries()) {
    const mode = presses[index]?.mode ?? "extra";
    const phase = presses[index]?.phase ?? "extra";
    const refused = phase === "stale replay";
    check(`${mode}: ${phase} trace terminal`, () => {
      assert.ok(start.traceId && start.spanId);
      const endings = trace.filter(
        (event) =>
          event.event === "span_end" &&
          event.fields?.operation === "engine.press" &&
          event.traceId === start.traceId &&
          event.spanId === start.spanId,
      );
      assert.equal(endings.length, 1);
      const terminal = endings[0]?.fields;
      assert.equal(terminal?.outcome, refused ? "refused" : "success");
      assert.equal(
        terminal?.errorCode,
        refused ? "native_action_refused" : undefined,
      );
      assert.ok(
        typeof terminal?.durationMs === "number" && terminal.durationMs >= 0,
      );
    });
  }
} catch (error) {
  if (failure === undefined) failure = error;
}
await writeFile(
  resolve(artifact, "result.json"),
  `${JSON.stringify(
    {
      outcome:
        failure === undefined && regressions.length === 0 ? "passed" : "failed",
      failure: failure === undefined ? undefined : String(failure),
      regressions,
      scenarios,
      traceSpans,
      traceFile: "private/app-trace.jsonl",
      hostExit: host?.exitCode,
      socketRemoved: !existsSync(socketPath),
    },
    null,
    2,
  )}\n`,
);
if (failure !== undefined) throw failure;
assert.deepEqual(
  regressions,
  [],
  `paired-read regression artifact: ${artifact}`,
);
console.log(`rust successor faults passed: ${artifact}`);
