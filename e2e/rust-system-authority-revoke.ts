// VM-only: owner-bound system-authority revocation over the production engine socket.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { fixtureSessions } from "./rust-fixture-sessions.js";
import {
  data,
  eventually,
  refused,
  type Snapshot,
  setup,
} from "./rust-system-lifecycle-helpers.js";

const expected = 6;
const lab = await setup({
  suite: "rust-system-lifecycle-authority-revoke",
  expected,
});
const sessions = fixtureSessions(lab);
const passed: string[] = [];
const evidence: Record<string, unknown> = {};
let failure: unknown;
let cleanupError: unknown;
const a = "authority-a";
const b = "authority-b";
const reused = "authority-reused";
const pass = (name: string) => {
  passed.push(name);
  console.log(`PASS ${name}`);
};
const revoke = async (session: string, observationId: string) => {
  const reply = await lab.call(
    { method: "system_authority_revoke", observationId },
    session,
  );
  assert.equal(reply.ok, true, JSON.stringify(reply.error));
  assert.equal(reply.data?.method, "system_authority_revoked");
  return reply.data;
};
const readLaunch = async (session: string) => {
  const snapshot = data<Snapshot>(
    await lab.call(
      {
        method: "system_read",
        kind: "launch",
        bundlePath: lab.bundlePath,
      },
      session,
    ),
  );
  assert.equal(snapshot.app?.pid, 0);
  assert.ok(snapshot.observationId);
  return snapshot.observationId;
};
const readApp = async (session: string, pid: number) => {
  const snapshot = data<Snapshot>(
    await lab.call(
      {
        method: "system_read",
        kind: "app",
        target: { kind: "pid", pid },
      },
      session,
    ),
  );
  assert.equal(snapshot.app?.pid, pid);
  assert.equal(snapshot.truncated, false);
  assert.ok(snapshot.observationId);
  const main = snapshot.windows.find((row) =>
    row.title.startsWith("lifecycle-private-title"),
  );
  assert.ok(main);
  assert.equal(main.actionable, true);
  return { id: snapshot.observationId, main };
};
const noop = (
  id: string,
  main: Awaited<ReturnType<typeof readApp>>["main"],
) => ({
  method: "system_action",
  observationId: id,
  action: "set_frame",
  windowId: main.id,
  x: main.bounds.X,
  y: main.bounds.Y,
  width: main.bounds.Width,
  height: main.bounds.Height,
});

try {
  await sessions.open([a, b, reused]);
  const topology = data<Snapshot>(
    await lab.call({ method: "system_read", kind: "topology" }, a),
  );
  assert.equal(topology.observationId, null);
  const oldLaunch = await readLaunch(a);
  const foreignLaunch = await readLaunch(b);
  const newerLaunch = await readLaunch(a);
  assert.notEqual(oldLaunch, newerLaunch);
  const oldAck = await revoke(a, oldLaunch);
  const foreignAck = await revoke(a, foreignLaunch);
  const absentAck = await revoke(a, randomUUID());
  assert.deepEqual(oldAck, foreignAck);
  assert.deepEqual(foreignAck, absentAck);
  // An actual launch from B proves A's foreign revoke did not remove the PID-zero plan.
  const started = data<{ confirmed: boolean; app: { pid: number } | null }>(
    await lab.call(
      {
        method: "system_action",
        observationId: foreignLaunch,
        action: "start",
      },
      b,
    ),
  );
  assert.equal(started.confirmed, true);
  assert.ok(started.app);
  const pid = started.app.pid;
  assert.ok(pid > 0);
  await eventually(
    async () => lab.readFixture().catch(() => null),
    (state) => state?.pid === pid && state.windows.length === 4,
    "the single background launch reached the fixture",
  );
  // A newer plan still exists; its own validation refuses the now-running bundle before dispatch.
  refused(
    await lab.call(
      { method: "system_action", observationId: newerLaunch, action: "start" },
      a,
    ),
    "element_changed",
  );
  await revoke(a, newerLaunch);
  refused(
    await lab.call(
      { method: "system_action", observationId: newerLaunch, action: "start" },
      a,
    ),
    "stale_observation",
  );
  refused(
    await lab.call(
      {
        method: "system_action",
        observationId: foreignLaunch,
        action: "start",
      },
      b,
    ),
    "stale_observation",
  );
  evidence.launch = { pid, oldLaunch, foreignLaunch, newerLaunch, oldAck };
  pass("PID-zero launch, foreign ID and delayed old-ID revoke remain isolated");

  const oldApp = await readApp(a, pid);
  const otherApp = await readApp(b, pid);
  const newerApp = await readApp(a, pid);
  assert.notEqual(oldApp.id, newerApp.id);
  await revoke(a, oldApp.id);
  await revoke(a, otherApp.id);
  for (const [session, observation] of [
    [a, newerApp],
    [b, otherApp],
  ] as const) {
    const result = data<{
      dispatched: boolean;
      unchanged: boolean;
      requiresObservation: boolean;
    }>(await lab.call(noop(observation.id, observation.main), session));
    assert.equal(result.dispatched, false);
    assert.equal(result.unchanged, true);
    assert.equal(result.requiresObservation, true);
    refused(
      await lab.call(noop(observation.id, observation.main), session),
      "stale_observation",
    );
  }
  evidence.retained = {
    old: oldApp.id,
    newer: newerApp.id,
    other: otherApp.id,
  };
  pass(
    "old and foreign revokes preserve independent one-use window authorities",
  );

  const owned = await readApp(a, pid);
  const first = await revoke(a, owned.id);
  const repeated = await revoke(a, owned.id);
  assert.deepEqual(first, repeated);
  refused(await lab.call(noop(owned.id, owned.main), a), "stale_observation");
  evidence.revoke = { id: owned.id, ack: first };
  pass("own exact revoke is idempotent and prevents later system dispatch");

  // Two independent socket requests race once against an unchanged frame: the native action
  // sends no input, and either the revoke or the action may win the shared store mutex.
  const racing = await readApp(a, pid);
  const [raceAck, raceAction] = await Promise.all([
    revoke(a, racing.id),
    lab.call(noop(racing.id, racing.main), a),
  ]);
  if (raceAction.ok) {
    const result = data<{ dispatched: boolean; unchanged: boolean }>(
      raceAction,
    );
    assert.equal(result.dispatched, false);
    assert.equal(result.unchanged, true);
  } else {
    refused(raceAction, "stale_observation");
  }
  evidence.concurrent = {
    id: racing.id,
    ack: raceAck,
    action: raceAction.ok ? "no_op" : "stale",
  };
  pass(
    "concurrent exact revoke and one-use consume have a safe terminal outcome",
  );

  const ax = data<{
    observationId: string;
    elements: { id: string; identifier?: string }[];
  }>(
    await lab.call(
      {
        method: "observe",
        target: { kind: "pid", pid },
        limit: 2000,
        maxDepth: 32,
        includeBlockers: false,
        requestWebAccessibility: false,
      },
      a,
    ),
  );
  const button = ax.elements.find(
    (row) => row.identifier === "compat.increment",
  );
  assert.ok(button);
  const before = (
    (await lab.readFixture()) as unknown as { compatibilityClicks: number }
  ).compatibilityClicks;
  await revoke(a, ax.observationId); // Not a system authority; must leave the AX store alone.
  data(
    await lab.call(
      {
        method: "press",
        observationId: ax.observationId,
        elementId: button.id,
      },
      a,
    ),
  );
  const after = await eventually(
    async () =>
      ((await lab.readFixture()) as unknown as { compatibilityClicks: number })
        .compatibilityClicks,
    (value) => value === before + 1,
    "one AX press after a system-only revoke",
  );
  evidence.ax = { observationId: ax.observationId, before, after };
  pass("system revoke does not remove the separate AX authority");

  const otherDuringClose = await readApp(b, pid);
  const retainedOnClose = await readApp(reused, pid);
  const disconnected = await lab.call(
    { method: "session_disconnected" },
    reused,
  );
  assert.equal(disconnected.ok, true, JSON.stringify(disconnected.error));
  // Retry only explicit cleanup-pending refusals, never an uncertain registration.
  await eventually(
    async () => {
      const reply = await lab.call({ method: "session_connected" }, reused);
      if (!reply.ok && reply.error?.code !== "session_cleanup_pending") {
        throw new Error(
          `unexpected enrollment result ${JSON.stringify(reply.error)}`,
        );
      }
      return reply;
    },
    (reply) => reply.ok,
    "old session cleanup drained before re-enrollment",
  );
  refused(
    await lab.call(noop(retainedOnClose.id, retainedOnClose.main), reused),
    "stale_observation",
  );
  const otherResult = data<{ unchanged: boolean }>(
    await lab.call(noop(otherDuringClose.id, otherDuringClose.main), b),
  );
  assert.equal(otherResult.unchanged, true);
  const fresh = await readApp(reused, pid);
  const freshResult = data<{ unchanged: boolean }>(
    await lab.call(noop(fresh.id, fresh.main), reused),
  );
  assert.equal(freshResult.unchanged, true);
  evidence.cleanup = {
    old: retainedOnClose.id,
    fresh: fresh.id,
    other: otherDuringClose.id,
  };
  pass(
    "session teardown removes only the closed owner's old system authorities",
  );
} catch (error) {
  failure = error;
} finally {
  try {
    await sessions.close();
  } catch (error) {
    cleanupError = error;
  }
  try {
    await lab.close();
  } catch (error) {
    cleanupError ??= error;
  }
  await writeFile(
    resolve(lab.artifact, "summary.json"),
    JSON.stringify(
      {
        suite: "rust-system-authority-revoke",
        passed,
        expected,
        ok: !failure && !cleanupError && passed.length === expected,
        error: failure === undefined ? null : String(failure),
        cleanupError: cleanupError === undefined ? null : String(cleanupError),
        evidence,
        privateReceipts: "private/receipts.json",
        unproven: [
          "JS failed/cancelled/reset cell integration",
          "lost terminal read response",
          "forcing both winners of concurrent revoke-versus-consume",
        ],
      },
      null,
      2,
    ),
  );
}
if (failure) throw failure;
if (cleanupError) throw cleanupError;
assert.equal(passed.length, expected);
console.log(
  `PASS rust-system-authority-revoke ${passed.length}; artifact ${lab.artifact}`,
);
