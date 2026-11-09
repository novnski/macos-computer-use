// Native launch-relative wait coverage with owned windows and enrolled engine sessions.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { desktopLab, type FixtureState } from "./rust-desktop-lab.js";
import { holdInput } from "./rust-js-input-wait.js";
import {
  data,
  eventually,
  type Snapshot,
} from "./rust-system-lifecycle-helpers.js";

const expiryOnly = process.argv.includes("--expiry");
const suite = expiryOnly
  ? "rust-start-window-wait-expiry"
  : "rust-start-window-wait";
const lab = await desktopLab(expiryOnly ? "start-wait-expiry" : suite);
const owner = "launch-wait-owner";
const peer = "launch-wait-peer";
const sessions: string[] = [];
const failures: unknown[] = [];
const cases: Record<string, unknown> = {};
const appPath = resolve(lab.artifact, "Rust Desktop Fixture.app");
const target = (pid: number) => ({ kind: "pid", pid });
const windowIds = (state: FixtureState) =>
  state.windows.map((window) => window.windowId).sort((a, b) => a - b);
type Wait = {
  matched: boolean;
  trigger: string;
  matchedConditions: number[];
  conditions: {
    baselineAvailable: boolean;
    latched: boolean;
    detail: { since?: string; surface?: { title: string } };
  }[];
};

async function enroll(session: string) {
  data(await lab.call({ method: "session_connected" }, session));
  sessions.push(session);
}

async function fixtureWindows(pid: number) {
  const snapshot = data<Snapshot>(
    await lab.call(
      { method: "system_read", kind: "app", target: target(pid) },
      owner,
    ),
  );
  assert.equal(snapshot.app?.pid, pid);
  assert.equal(snapshot.truncated, false);
  return snapshot;
}

async function reopen(
  pid: number,
  wire?: { inputWaitMs?: number; traceId?: string },
) {
  const before = await lab.readState();
  assert.equal(before.pid, pid);
  const reply = data<{ status: string; app: { pid: number } }>(
    await lab.call(
      { method: "start_app", app: appPath, placement: "none" },
      owner,
      wire,
    ),
  );
  assert.equal(reply.status, "dispatched");
  assert.equal(reply.app.pid, pid);
  const after = await lab.readState();
  assert.equal(after.launchedAt, before.launchedAt);
  assert.deepEqual(windowIds(after), windowIds(before));
  return { before, reply, after };
}

async function openWindow(pid: number) {
  const before = await lab.readState();
  assert.equal(before.pid, pid);
  const prior = new Set(windowIds(before));
  await lab.command("window");
  const after = await eventually(
    lab.readState,
    (state) => state.pid === pid && state.windows.length === prior.size + 1,
    "one new owned fixture window exists",
  );
  assert(windowIds(after).filter((id) => prior.has(id)).length === prior.size);
  const newWindow = after.windows.find((row) => !prior.has(row.windowId));
  assert(newWindow);
  await eventually(
    async () => lab.probe(),
    (probe) =>
      probe.windowListComplete &&
      probe.windows.some(
        (row) => row.pid === pid && row.id === newWindow.windowId,
      ),
    "new fixture window is present in the independent CG inventory",
  );
  const window = (await fixtureWindows(pid)).windows.find(
    (row) => row.windowId === newWindow.windowId,
  );
  assert(window?.title);
  return { before, after, window };
}

async function createdWait(pid: number, session: string, title?: string) {
  return data<Wait>(
    await lab.call(
      {
        method: "compatibility_wait",
        target: target(pid),
        conditions: [
          {
            kind: "window",
            event: "created",
            type: "window",
            title,
            exact: true,
          },
        ],
        timeoutMs: 500,
        observe: false,
      },
      session,
    ),
  );
}

function assertTimeout(result: Wait, since?: "start_app") {
  assert.equal(result.matched, false);
  assert.equal(result.trigger, "timeout");
  assert.deepEqual(result.matchedConditions, []);
  assert.equal(result.conditions[0]?.baselineAvailable, true);
  assert.equal(result.conditions[0]?.latched, false);
  assert.equal(result.conditions[0]?.detail.since, since);
}

async function concurrentAdmission(pid: number) {
  const release = await holdInput();
  const traceId = randomUUID();
  const launch = reopen(pid, { inputWaitMs: 5_000, traceId }).then(
    (value) => ({ ok: true as const, value }),
    (error: unknown) => ({ ok: false as const, error }),
  );
  type Span = {
    traceId?: string;
    event?: string;
    fields?: { operation?: string };
  };
  const spans = async () => {
    const raw = await readFile(
      resolve(lab.privateDirectory, "trace.jsonl"),
      "utf8",
    ).catch(() => "");
    return raw
      .split("\n")
      .slice(0, -1)
      .filter(Boolean)
      .map((line) => JSON.parse(line) as Span)
      .filter(
        (row) =>
          row.traceId === traceId &&
          row.fields?.operation === "engine.start_app",
      );
  };
  const overlapFailures: unknown[] = [];
  let invalidation: unknown;
  let startSpans: Span[] | undefined;
  try {
    startSpans = await eventually(
      spans,
      (rows) => rows.some((row) => row.event === "span_start"),
      "launch reached outer admission while the input lock is held",
      2_500,
    );
    assert(!startSpans.some((row) => row.event === "span_end"));
    // This admitted mutation refuses on the stale list before its own input lock.
    const reply = await lab.call(
      {
        method: "desktop_action",
        listId: randomUUID(),
        itemId: "i1",
        operation: "open",
      },
      owner,
    );
    invalidation = reply;
    assert.equal(reply.ok, false);
    assert.equal(reply.error?.code, "stale_observation");
    assert(
      !(await spans()).some((row) => row.event === "span_end"),
      "launch is still blocked when the intervening mutation returns",
    );
  } catch (error) {
    overlapFailures.push(error);
  }
  await release().catch((error) => overlapFailures.push(error));
  const completed = await launch;
  if (!completed.ok) overlapFailures.push(completed.error);
  if (overlapFailures.length || !completed.ok)
    throw new AggregateError(
      overlapFailures,
      "Concurrent launch admission failed",
    );

  const created = await openWindow(pid);
  const result = await createdWait(pid, owner, created.window.title);
  return {
    traceId,
    startSpans,
    invalidation,
    launch: completed.value,
    created,
    result,
  };
}

try {
  await enroll(owner);
  if (!expiryOnly) await enroll(peer);
  const fixture = await lab.launchFixture();
  const pid = fixture.pid;
  const originalWindow = fixture.windows[0];
  assert(originalWindow);

  if (expiryOnly) {
    const launch = await reopen(pid);
    const created = await openWindow(pid);
    const started = performance.now();
    const deadline = started + 120_000;
    while (performance.now() < deadline)
      await Bun.sleep(Math.ceil(deadline - performance.now()));
    const result = await createdWait(pid, owner, created.window.title);
    cases.expiry = {
      launch,
      created,
      elapsedMs: performance.now() - started,
      result,
    };
    assertTimeout(result);
  } else {
    const isolatedLaunch = await reopen(pid);
    const isolatedWindow = await openWindow(pid);
    const peerResult = await createdWait(
      pid,
      peer,
      isolatedWindow.window.title,
    );
    const ownerResult = await createdWait(
      pid,
      owner,
      isolatedWindow.window.title,
    );
    const repeated = await createdWait(pid, owner, isolatedWindow.window.title);
    cases.sessionIsolation = {
      launch: isolatedLaunch,
      created: isolatedWindow,
      peerResult,
      ownerResult,
      repeated,
    };
    assertTimeout(peerResult);
    assert.equal(ownerResult.matched, true);
    assert.equal(ownerResult.conditions[0]?.detail.since, "start_app");
    assert.equal(
      ownerResult.conditions[0]?.detail.surface?.title,
      isolatedWindow.window.title,
    );
    assertTimeout(repeated);

    const existing = (await fixtureWindows(pid)).windows.find(
      (row) => row.windowId === originalWindow.windowId,
    );
    assert(existing?.title);
    const existingLaunch = await reopen(pid);
    const existingResult = await createdWait(pid, owner, existing.title);
    cases.reopenExisting = {
      launch: existingLaunch,
      window: existing,
      result: existingResult,
    };
    assertTimeout(existingResult, "start_app");

    const mutationLaunch = await reopen(pid);
    const mutationWindow = await openWindow(pid);
    const beforeMove = await fixtureWindows(pid);
    const moveWindow = beforeMove.windows.find(
      (row) => row.windowId === originalWindow.windowId,
    );
    assert(
      moveWindow?.actionable && moveWindow.movable && beforeMove.observationId,
    );
    const moved = data<{ dispatched: boolean; confirmed: boolean }>(
      await lab.call(
        {
          method: "system_action",
          observationId: beforeMove.observationId,
          action: "move",
          windowId: moveWindow.id,
          x: moveWindow.bounds.X + 20,
          y: moveWindow.bounds.Y,
        },
        owner,
      ),
    );
    assert.equal(moved.dispatched, true);
    assert.equal(moved.confirmed, true);
    const movedFixture = await eventually(
      lab.readState,
      (state) =>
        state.windows.some(
          (row) =>
            row.windowId === originalWindow.windowId &&
            Math.abs(row.frame.x - (moveWindow.bounds.X + 20)) < 1,
        ),
      "owned fixture confirms the intervening frame mutation",
    );
    const afterMutation = await createdWait(
      pid,
      owner,
      mutationWindow.window.title,
    );
    cases.interveningMutation = {
      launch: mutationLaunch,
      created: mutationWindow,
      moved,
      movedFixture,
      result: afterMutation,
    };
    assertTimeout(afterMutation);

    const failedLaunchBaseline = await reopen(pid);
    const failedLaunchWindow = await openWindow(pid);
    const missing = resolve(lab.artifact, "NoSuchOwnedFixture.app");
    assert(!existsSync(missing));
    const failedLaunch = await lab.call(
      { method: "start_app", app: missing },
      owner,
    );
    assert.equal(failedLaunch.ok, false);
    assert.equal(failedLaunch.error?.code, "application_not_found");
    const afterFailedLaunch = await createdWait(
      pid,
      owner,
      failedLaunchWindow.window.title,
    );
    cases.failedLaunch = {
      launch: failedLaunchBaseline,
      created: failedLaunchWindow,
      refused: failedLaunch,
      result: afterFailedLaunch,
    };
    assertTimeout(afterFailedLaunch);

    const concurrent = await concurrentAdmission(pid);
    cases.concurrentAdmission = concurrent;
    assertTimeout(concurrent.result);

    const replacementLaunch = await reopen(pid);
    const retired = await lab.retireFixture();
    const replacement = await lab.launchFixture();
    assert.notEqual(replacement.pid, retired.state.pid);
    assert(replacement.launchedAt > retired.state.launchedAt);
    assert.equal(replacement.executable, retired.state.executable);
    const replacementWindow = (
      await fixtureWindows(replacement.pid)
    ).windows.find((row) => row.windowId === replacement.windows[0]?.windowId);
    assert(replacementWindow?.title);
    const afterReplacement = await createdWait(
      replacement.pid,
      owner,
      replacementWindow.title,
    );
    cases.identityReplacement = {
      launch: replacementLaunch,
      retired,
      replacement,
      result: afterReplacement,
    };
    assertTimeout(afterReplacement);
  }
} catch (error) {
  failures.push(error);
} finally {
  for (const session of sessions) {
    try {
      data(await lab.call({ method: "session_disconnected" }, session));
    } catch (error) {
      failures.push(error);
    }
  }
  await lab.close().catch((error) => failures.push(error));
  await writeFile(
    resolve(lab.artifact, "result.json"),
    JSON.stringify(
      { suite, ok: failures.length === 0, cases, errors: failures.map(String) },
      null,
      2,
    ),
  );
}
if (failures.length)
  throw new AggregateError(failures, "Launch-relative wait checks failed");
console.log(`PASS ${suite}; artifact ${lab.artifact}`);
