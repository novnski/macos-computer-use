// VM-only late AX negatives against a real AppKit fixture and the real engine socket.
// Failure inventory: /tmp/mcu-wave1-late-ax-single-failure-inventory.md (design time).

import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, realpathSync } from "node:fs";
import { readFile, rm, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { type BackgroundApp, launchInBackground } from "./focus-guard.js";
import { eventually, processEnv } from "./rust-action-settle-helpers.js";
import { appBinary, privateEngineEnvironment } from "./rust-environment.js";
import { lateBatchCancellation } from "./rust-late-ax-batch-cancel.js";
import { lateNativeSequence } from "./rust-late-ax-sequence.js";
import {
  cancelEngineCall,
  type EngineReply,
  engineCall,
  startEngineCall,
} from "./rust-late-ax-wire.js";
import { staleAcknowledgementGuidance } from "./rust-stale-ack-guidance.js";
import { harness } from "./rust-workflows-harness.js";
import { signForTests } from "./sign.js";
import { socketPath } from "./socket-dir.js";

assert.equal(
  process.env.MACOS_COMPUTER_USE_E2E_VM,
  "1",
  "VM-only late AX negatives",
);
assert.equal(
  execFileSync("/usr/sbin/sysctl", ["-n", "kern.hv_vmm_present"], {
    encoding: "utf8",
  }).trim(),
  "1",
);
const h = await harness({ suite: "rust-late-ax-negatives" });
const socket = socketPath("late-engine.sock");
const ready = resolve(h.privateDir, "late-ready");
const stop = resolve(h.privateDir, "late-stop");
const trace = resolve(h.privateDir, "late-trace.jsonl");
const artifact = resolve(h.artifact, "late-ax-negatives.json");
const fixtureApp = resolve(h.artifact, "Rust Workflows Fixture.app");
const fixtureBinary = resolve(fixtureApp, "Contents/MacOS/workflows-fixture");
const pidProbe = resolve(h.privateDir, "late-pid-probe");
const receipts: Record<string, unknown>[] = [];
const sessions: string[] = [];
let active: ReturnType<typeof startEngineCall> | undefined;
let activeSettled = false;
let second: BackgroundApp | undefined;
let secondIdentity:
  | { pid: number; executable: string; processStart: string }
  | undefined;
let failure: unknown;
const cleanupErrors: unknown[] = [];
let hostError = "";
let hostFailure: Error | undefined;
const host = spawn(appBinary(h.root), ["--engine-host"], {
  cwd: h.root,
  env: privateEngineEnvironment(
    h.root,
    {
      ...processEnv(),
      MACOS_COMPUTER_USE_ENGINE_SOCKET: socket,
      MACOS_COMPUTER_USE_READY_FILE: ready,
      MACOS_COMPUTER_USE_STOP_FILE: stop,
      MACOS_COMPUTER_USE_TRACE_FILE: trace,
      MACOS_COMPUTER_USE_LOG_STDERR: "0",
      MACOS_COMPUTER_USE_RUST_APP_PREVIEW: "1",
    },
    "engine-host",
  ),
  stdio: ["ignore", "ignore", "pipe"],
  detached: true,
});
host.on("error", (error) => {
  hostFailure = error;
});
host.stderr.on("data", (chunk) => {
  hostError = `${hostError}${chunk}`.slice(-4000);
});
const hostExited = () =>
  hostFailure !== undefined ||
  host.exitCode !== null ||
  host.signalCode !== null;
const save = async () =>
  writeFile(
    artifact,
    JSON.stringify(
      {
        receipts,
        failure: failure === undefined ? null : String(failure),
        cleanupErrors: cleanupErrors.map(String),
      },
      null,
      2,
    ),
  );
type FixtureState = {
  pid: number;
  count: number;
  events: { name: string; at: number }[];
};
type Observation = {
  observationId: string;
  app: { pid: number };
  elements: { id: string; identifier?: string; title?: string }[];
};
type ProcessIdentity = {
  pid: number;
  executable: string;
  processStart: string;
};
const eventCount = (state: FixtureState, name: string) =>
  state.events.filter((event) => event.name === name).length;
const read = async (path: string): Promise<FixtureState> =>
  JSON.parse(await readFile(path, "utf8")) as FixtureState;
const probe = (pid: number): ProcessIdentity =>
  JSON.parse(
    execFileSync(pidProbe, [String(pid)], { encoding: "utf8", timeout: 5_000 }),
  ) as ProcessIdentity;
function sameOwned(expected: ProcessIdentity) {
  const current = probe(expected.pid);
  assert.equal(current.pid, expected.pid);
  assert.equal(
    realpathSync(current.executable),
    realpathSync(fixtureBinary),
    "kernel path is the owned fixture",
  );
  assert.equal(
    current.processStart,
    expected.processStart,
    "PID still names the original fixture process",
  );
  return current;
}
async function connected(label: string) {
  const session = `late-ax-${label}-${randomUUID()}`;
  sessions.push(session);
  const response = await engineCall(socket, session, {
    method: "session_connected",
  });
  assert.equal(response.ok, true, JSON.stringify(response.error));
  return session;
}
async function observe(session: string, pid: number) {
  const response = await engineCall(socket, session, {
    method: "observe",
    target: { kind: "pid", pid },
    limit: 500,
    maxDepth: 24,
    includeBlockers: false,
    requestWebAccessibility: false,
  });
  assert.equal(response.ok, true, JSON.stringify(response.error));
  const observation = response.data?.data as unknown as Observation;
  assert.equal(observation.app.pid, pid);
  assert.ok(observation.observationId);
  // This raw observe was actually received by the test, unlike hidden interim reads.
  const ack = await engineCall(socket, session, {
    method: "observation_published",
    observationId: observation.observationId,
  });
  assert.equal(ack.ok, true, JSON.stringify(ack.error));
  return observation;
}
function dialogTarget(observation: Observation) {
  const target = observation.elements.find(
    (row) =>
      row.identifier === "batch.dialog-press" || row.title === "Dialog press",
  );
  assert.ok(target?.id, "observed Dialog press control");
  return target.id;
}
function lateRequest(observation: Observation) {
  return {
    method: "action_contract",
    request: {
      method: "press",
      observationId: observation.observationId,
      elementId: dialogTarget(observation),
    },
    options: { includeScreenshot: true },
  };
}
function noAuthority(reply: EngineReply) {
  const payload = reply.data?.data as
    | {
        observationId?: unknown;
        elements?: unknown;
        screenshot?: {
          captureId?: unknown;
          imageHandle?: unknown;
          data?: unknown;
        };
      }
    | undefined;
  assert.ok(
    payload?.observationId == null,
    "no successor observation is published",
  );
  assert.ok(
    payload?.elements == null,
    "no unvalidated successor rows are published",
  );
  assert.ok(
    payload?.screenshot?.captureId == null &&
      payload?.screenshot?.imageHandle == null &&
      payload?.screenshot?.data == null,
    "no image authority or bytes are published",
  );
  assert.ok(
    reply.error?.details?.observationId == null &&
      reply.error?.details?.captureId == null,
    "error details contain no action authority",
  );
}
function unknownTerminal(reply: EngineReply) {
  if (reply.ok) {
    const data = reply.data?.data as
      | {
          outcome?: string;
          replay?: boolean;
          requiresObservation?: boolean;
          lateAction?: { action: string; axError: number };
        }
      | undefined;
    assert.equal(data?.outcome, "unknown");
    assert.equal(data?.replay, false);
    assert.equal(data?.requiresObservation, true);
    assert.deepEqual(data?.lateAction, { action: "AXPress", axError: -25204 });
  } else {
    assert.equal(reply.error?.outcome, "unknown", JSON.stringify(reply.error));
    assert.ok(
      reply.error?.details?.replay === false ||
        /do not replay/i.test(reply.error?.message ?? ""),
    );
  }
  noAuthority(reply);
}
try {
  await eventually(
    async () => existsSync(socket) && existsSync(ready) && !hostExited(),
    Boolean,
    "late engine ready",
    10_000,
  );
  execFileSync(
    "xcrun",
    [
      "swiftc",
      "-swift-version",
      "5",
      "e2e/CapturePerfProbe.swift",
      "-o",
      pidProbe,
    ],
    { cwd: h.root, stdio: "pipe", timeout: 30_000 },
  );
  signForTests(pidProbe);

  await staleAcknowledgementGuidance({
    socket,
    session: await connected("stale-ack"),
    foreignSession: await connected("stale-foreign"),
    fixturePid: h.fixture.pid,
    observe,
    readState: h.readState,
    receipt: async (value) => {
      receipts.push(value);
      await save();
    },
  });

  // Cancel only after the fixture has independently recorded the dialog opening. The original
  // socket remains open to receive the actual post-dispatch EngineReply.
  const cancelSession = await connected("cancel");
  const cancelBefore = await h.readState();
  const openedBefore = eventCount(cancelBefore, "dialog_opened");
  const returnedBefore = eventCount(cancelBefore, "dialog_press_returned");
  const dismissedBefore = eventCount(cancelBefore, "dialog_dismissed");
  const cancelObs = await observe(cancelSession, h.fixture.pid);
  const cancelCall = startEngineCall(
    socket,
    cancelSession,
    lateRequest(cancelObs),
  );
  active = cancelCall;
  activeSettled = false;
  void cancelCall.result.then(
    () => {
      activeSettled = true;
    },
    () => {
      activeSettled = true;
    },
  );
  const opened = await eventually(
    h.readState,
    (state) => eventCount(state, "dialog_opened") === openedBefore + 1,
    "dialog opened before cancellation",
    2_500,
  );
  assert.ok(
    Date.now() - cancelCall.startedAt < 2_800,
    "cancel before the AX timeout budget",
  );
  assert.equal(
    activeSettled,
    false,
    "original engine call is still pending at cancellation",
  );
  const cancelAt = Date.now();
  await cancelEngineCall(socket, cancelCall.id);
  const cancelled = await cancelCall.result;
  active = undefined;
  receipts.push({
    case: "cancel-after-dialog-open",
    requestId: cancelCall.id,
    requestStartedAt: cancelCall.startedAt,
    observationId: cancelObs.observationId,
    cancelAt,
    terminal: cancelled,
    fixtureAtCancel: opened,
  });
  await save();
  assert.equal(cancelled.ok, false);
  assert.equal(cancelled.error?.outcome, "unknown");
  assert.equal(cancelled.error?.details?.outcome, "unknown");
  assert.equal(cancelled.error?.details?.replay, false);
  assert.equal(cancelled.error?.details?.requiresObservation, true);
  assert.equal(cancelled.error?.details?.postDispatch, true);
  assert.equal(
    cancelled.error?.details?.followupCode,
    "cancelled_after_dispatch",
  );
  assert.deepEqual(cancelled.error?.details?.lateAction, {
    action: "AXPress",
    axError: -25204,
  });
  noAuthority(cancelled);
  const oldAck = await engineCall(socket, cancelSession, {
    method: "observation_published",
    observationId: cancelObs.observationId,
  });
  assert.equal(oldAck.ok, false);
  assert.equal(oldAck.error?.code, "stale_observation");
  // No dismiss or other input: the fixture's own bounded modal loop ends on its own.
  const afterCancel = await eventually(
    h.readState,
    (state) =>
      eventCount(state, "dialog_press_returned") === returnedBefore + 1,
    "cancelled dialog handler returns",
    12_000,
  );
  assert.equal(eventCount(afterCancel, "dialog_opened"), openedBefore + 1);
  assert.equal(eventCount(afterCancel, "dialog_dismissed"), dismissedBefore);
  assert.equal(afterCancel.count, cancelBefore.count);
  const inputKinds = [
    "increment",
    "noop",
    "target_pressed",
    "target_clicked",
    "slider",
    "step_slider",
    "shifted",
    "grown",
    "dialog_dismissed",
  ];
  assert.equal(
    afterCancel.events
      .slice(cancelBefore.events.length)
      .filter((event) => inputKinds.includes(event.name)).length,
    0,
    "no later fixture input was sent",
  );
  receipts.push({
    case: "cancel-fixture-settled",
    fixture: afterCancel,
    oldAck,
  });
  await save();

  await lateBatchCancellation({
    socket,
    session: await connected("batch-cancel"),
    fixturePid: h.fixture.pid,
    readState: h.readState,
    observe,
    start: (call) => {
      active = call;
      activeSettled = false;
      void call.result.then(
        () => {
          activeSettled = true;
        },
        () => {
          activeSettled = true;
        },
      );
    },
    settled: () => activeSettled,
    finish: () => {
      active = undefined;
    },
    receipt: async (value) => {
      receipts.push(value);
      await save();
    },
  });

  await lateNativeSequence({
    socket,
    session: await connected("native-sequence"),
    fixturePid: h.fixture.pid,
    readState: h.readState,
    observe,
    start: (call) => {
      active = call;
      activeSettled = false;
      void call.result.then(
        () => {
          activeSettled = true;
        },
        () => {
          activeSettled = true;
        },
      );
    },
    finish: () => {
      active = undefined;
    },
    receipt: async (value) => {
      receipts.push(value);
      await save();
    },
  });

  // Launch a second, independently owned copy. Never signal a process until its kernel path and
  // process-start identity match this test's signed executable. This tests real termination,
  // not synthetic PID reuse, and sends no input after the one dialog press.
  const secondState = resolve(h.privateDir, "terminated-fixture.json");
  await rm(secondState, { force: true });
  second = await launchInBackground(fixtureApp, [secondState], async () =>
    existsSync(secondState) ? (await read(secondState)).pid : undefined,
  );
  secondIdentity = probe(second.pid);
  sameOwned(secondIdentity);
  const terminateSession = await connected("terminate");
  const terminationBefore = await read(secondState);
  const terminationObs = await observe(terminateSession, second.pid);
  const terminateCall = startEngineCall(
    socket,
    terminateSession,
    lateRequest(terminationObs),
  );
  active = terminateCall;
  activeSettled = false;
  void terminateCall.result.then(
    () => {
      activeSettled = true;
    },
    () => {
      activeSettled = true;
    },
  );
  const terminationOpened = await eventually(
    () => read(secondState),
    (state) =>
      eventCount(state, "dialog_opened") ===
      eventCount(terminationBefore, "dialog_opened") + 1,
    "termination fixture dialog opened",
    2_500,
  );
  assert.ok(
    Date.now() - terminateCall.startedAt < 2_800,
    "terminate original fixture before AX timeout",
  );
  assert.equal(
    activeSettled,
    false,
    "original engine call is still pending at termination",
  );
  sameOwned(secondIdentity);
  const terminatedAt = Date.now();
  process.kill(second.pid, "SIGTERM");
  await Promise.race([
    second.exited,
    Bun.sleep(5_000).then(() => {
      throw new Error("owned fixture did not terminate");
    }),
  ]);
  const terminated = await terminateCall.result;
  active = undefined;
  receipts.push({
    case: "original-process-terminated",
    requestId: terminateCall.id,
    requestStartedAt: terminateCall.startedAt,
    identity: secondIdentity,
    terminatedAt,
    observationId: terminationObs.observationId,
    terminal: terminated,
    fixtureBeforeTermination: terminationOpened,
  });
  await save();
  unknownTerminal(terminated);
  assert.equal(
    eventCount(terminationOpened, "dialog_opened"),
    eventCount(terminationBefore, "dialog_opened") + 1,
  );
  assert.equal(
    eventCount(terminationOpened, "dialog_dismissed"),
    eventCount(terminationBefore, "dialog_dismissed"),
  );
  assert.equal(terminationOpened.count, terminationBefore.count);
  const terminatedAck = await engineCall(socket, terminateSession, {
    method: "observation_published",
    observationId: terminationObs.observationId,
  });
  assert.equal(terminatedAck.ok, false);
  assert.equal(terminatedAck.error?.code, "stale_observation");
  receipts.push({ case: "terminated-old-authority", ack: terminatedAck });
  await save();
} catch (error) {
  failure = error;
}

// Settle any still-open request by cancellation only; never replay its input.
if (active) {
  if (!activeSettled) {
    try {
      await cancelEngineCall(socket, active.id);
    } catch (error) {
      cleanupErrors.push(error);
    }
  }
  try {
    receipts.push({ case: "cleanup-terminal", terminal: await active.result });
  } catch (error) {
    cleanupErrors.push(error);
  }
}
if (second) {
  try {
    let alive = true;
    try {
      process.kill(second.pid, 0);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ESRCH") alive = false;
      else throw error;
    }
    if (alive) {
      // If setup failed before identity was saved, establish kernel identity now; never signal
      // the PID unless the path and process start match the exact test-owned fixture.
      const owned = secondIdentity ?? probe(second.pid);
      sameOwned(owned);
      process.kill(second.pid, "SIGTERM");
      await Promise.race([
        second.exited,
        Bun.sleep(5_000).then(() => {
          throw new Error("owned fixture cleanup timed out");
        }),
      ]);
    }
  } catch (error) {
    cleanupErrors.push(error);
  }
}
for (const session of sessions) {
  try {
    const closed = await engineCall(
      socket,
      session,
      { method: "session_disconnected" },
      5_000,
    );
    assert.equal(closed.ok, true, JSON.stringify(closed.error));
  } catch (error) {
    cleanupErrors.push(error);
  }
}
try {
  if (!hostExited()) {
    await writeFile(stop, "stop\n");
    try {
      await eventually(
        async () => hostExited(),
        Boolean,
        "late engine stopped",
        8_000,
      );
    } catch (error) {
      if (!hostExited() && host.pid) process.kill(-host.pid, "SIGKILL");
      await eventually(
        async () => hostExited(),
        Boolean,
        "owned engine group reaped",
        5_000,
      );
      throw error;
    }
  }
  if (hostFailure) throw hostFailure;
  assert.equal(host.exitCode, 0, `engine exit: ${hostError}`);
} catch (error) {
  cleanupErrors.push(error);
}
try {
  await h.close(failure);
} catch (error) {
  cleanupErrors.push(error);
}
try {
  await save();
} catch (error) {
  cleanupErrors.push(error);
}
if (failure !== undefined || cleanupErrors.length)
  throw new AggregateError(
    [failure, ...cleanupErrors].filter((error) => error !== undefined),
    "late AX negatives failed",
  );
console.log(`late AX negatives passed: ${artifact}`);
