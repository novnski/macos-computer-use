// RM-043 native sequencing E2E. The VM fixture's state proves delivered input independently.
import assert from "node:assert/strict";
import { eventually, resultText } from "./rust-action-settle-helpers.js";
import { harness, type Report } from "./rust-workflows-harness.js";
import { remoteScenarios } from "./rust-workflows-remote.js";
import { selectorScenarios } from "./rust-workflows-selectors.js";

const h = await harness();
const press = (identifier = "batch.increment") => ({
  kind: "press",
  identifier,
});
const wait = (identifier: string, timeout_ms = 500) => ({
  kind: "wait",
  condition: { kind: "element_exists", identifier },
  timeout_ms,
});
let failure: unknown;
try {
  const a = await h.connect("a");
  const b = await h.connect("b");
  const catalog = await a.listTools();
  for (const name of ["mcu_rust_batch", "mcu_rust_wait", "mcu_rust_workflow"])
    assert.ok(
      catalog.tools.some((tool) => tool.name === name),
      name,
    );

  await selectorScenarios(h, a);

  await h.reset();
  const starting = await h.observe(a);
  const completed = await h.report(a, "mcu_rust_batch", starting, [
    press(),
    { kind: "set_value", identifier: "batch.name", text: "reviewed batch" },
    {
      kind: "wait",
      condition: {
        kind: "element_value",
        identifier: "batch.name",
        equals: "reviewed batch",
      },
      timeout_ms: 1500,
    },
    press(),
  ]);
  assert.equal(completed.status, "completed");
  assert.equal(completed.steps.length, 4);
  assert.equal(completed.requiresObservation, false);
  assert.ok(completed.observationId);
  assert.match(completed.runId, /^[0-9a-f-]{36}$/);
  assert.equal((await h.readState()).count, 2);
  const replay = await h.call(a, "mcu_rust_batch", {
    observation_id: starting.observationId,
    steps: [press()],
  });
  assert.equal(replay.isError, true);
  assert.match(resultText(replay), /stale_observation/);
  assert.equal((await h.readState()).count, 2);

  await h.reset();
  const workflow = await h.report(a, "mcu_rust_workflow", await h.observe(a), [
    press("batch.open-now"),
    wait("batch.close-panel"),
    press("batch.close-panel"),
    {
      kind: "wait",
      condition: { kind: "element_absent", identifier: "batch.close-panel" },
      timeout_ms: 1500,
    },
    press(),
  ]);
  assert.equal(workflow.status, "completed");
  assert.equal((await h.readState()).count, 1);
  assert.equal((await h.readState()).panelOpen, false);

  await h.reset();
  const divergedStart = await h.observe(a);
  const diverged = await h.report(a, "mcu_rust_batch", divergedStart, [
    press(),
    press("missing.target"),
    press(),
  ]);
  assert.equal(diverged.status, "diverged");
  assert.equal(diverged.stoppedAt, 1);
  assert.equal(diverged.steps.length, 2);
  assert.equal(diverged.observationId, null);
  assert.equal(diverged.requiresObservation, true);
  assert.equal((await h.readState()).count, 1);

  await h.reset();
  const prefix = "x".repeat(4000);
  const fullValue = `${prefix}tail`;
  const prefixRefused = await h.report(
    a,
    "mcu_rust_batch",
    await h.observe(a),
    [
      { kind: "set_value", identifier: "batch.name", text: fullValue },
      {
        kind: "wait",
        condition: {
          kind: "element_value",
          identifier: "batch.name",
          equals: prefix,
        },
        timeout_ms: 200,
      },
      press(),
    ],
  );
  assert.equal(
    prefixRefused.status,
    "diverged",
    "a capped AX value prefix is not equality",
  );
  assert.equal(prefixRefused.stoppedAt, 1);
  assert.equal((await h.readState()).count, 0);
  const exactValue = h.json<{ met: boolean }>(
    await h.call(a, "mcu_rust_wait", {
      app: String(h.fixture.pid),
      condition: {
        kind: "element_value",
        identifier: "batch.name",
        equals: fullValue,
      },
      timeout_ms: 1500,
    }),
  );
  assert.equal(
    exactValue.met,
    true,
    "full AX value matches beyond the public cap",
  );
  h.scenarios.push({
    scenario: "full-value fingerprint equality",
    ...exactValue,
    elements: undefined,
  });

  await h.reset();
  const noSuccessor = await h.report(a, "mcu_rust_batch", await h.observe(a), [
    press("batch.noop"),
    press(),
  ]);
  assert.equal(noSuccessor.status, "uncertain");
  assert.equal(noSuccessor.stoppedAt, 0);
  assert.equal(noSuccessor.steps[0]?.dispatched, true);
  assert.equal(noSuccessor.observationId, null);
  assert.equal(
    (await h.readState()).count,
    0,
    "unconfirmed effect grants no later action",
  );

  const standalone = h.json<{
    met: boolean;
    elapsedMs: number;
    observationId: string | null;
  }>(
    await h.call(a, "mcu_rust_wait", {
      app: String(h.fixture.pid),
      condition: { kind: "element_exists", identifier: "missing.target" },
      timeout_ms: 200,
    }),
  );
  assert.equal(standalone.met, false);
  assert.equal(standalone.observationId, null);
  assert.ok(standalone.elapsedMs < 1500, JSON.stringify(standalone));
  h.scenarios.push({ scenario: "bounded standalone wait", ...standalone });

  await h.reset();
  const oa = await h.observe(a);
  const ob = await h.observe(b);
  const pending = h.report(a, "mcu_rust_batch", oa, [
    press(),
    wait("missing.target", 2500),
    press(),
  ]);
  await eventually(
    h.readState,
    (state) => state.count === 1,
    "batch holds lock",
  );
  const competing = await h.call(b, "mcu_rust_batch", {
    observation_id: ob.observationId,
    steps: [press()],
  });
  assert.equal(competing.isError, true);
  assert.match(resultText(competing), /action_busy/);
  const held = await pending;
  assert.equal(held.status, "diverged");
  assert.equal(held.stoppedAt, 1);
  assert.equal((await h.readState()).count, 1);
  h.scenarios.push({
    scenario: "different TMPDIR processes share action lock",
    refused: resultText(competing),
  });

  await h.reset();
  const deadline = await h.report(
    a,
    "mcu_rust_batch",
    await h.observe(a),
    [wait("missing.target", 5000), press()],
    { timeout_ms: 200 },
  );
  assert.equal(deadline.status, "timed_out");
  assert.equal(deadline.stoppedAt, 0);
  assert.ok(deadline.elapsedMs < 1500);
  assert.equal((await h.readState()).count, 0);

  await h.reset();
  const cancelObservation = await h.observe(a);
  const controller = new AbortController();
  const cancelled = h
    .call(
      a,
      "mcu_rust_batch",
      {
        observation_id: cancelObservation.observationId,
        // The remote lane below proves explicit transport cancellation. This embedded stdio lane
        // proves only prompt caller abort plus bounded terminal lock release and no second input.
        steps: [press(), wait("missing.target", 1000), press()],
      },
      controller.signal,
    )
    .then(
      () => "unexpected success",
      (error: unknown) => String(error),
    );
  await eventually(
    h.readState,
    (state) => state.count === 1,
    "cancel after first delivery",
  );
  controller.abort();
  assert.match(await cancelled, /abort|cancel/i);
  await eventually(
    h.actionLockAvailable,
    Boolean,
    "caller-aborted batch released the action lock",
    10000,
  );
  assert.equal((await h.readState()).count, 1);
  const cancelReplay = await h.call(a, "mcu_rust_batch", {
    observation_id: cancelObservation.observationId,
    steps: [press()],
  });
  assert.match(resultText(cancelReplay), /stale_observation/);
  h.scenarios.push({
    scenario: "caller-aborted bounded sequence releases lock and cannot replay",
    count: (await h.readState()).count,
  });

  await h.reset();
  const unknownObservation = await h.observe(a);
  const unknown = await h.report(a, "mcu_rust_batch", unknownObservation, [
    press("batch.slow"),
    press(),
  ]);
  assert.equal(unknown.status, "uncertain");
  assert.equal(unknown.stoppedAt, 0);
  assert.equal(unknown.steps.length, 1, JSON.stringify(unknown.steps));
  assert.equal(unknown.steps[0]?.status, "uncertain");
  // docs/features/rust-native-workflows.md: null is unknown delivery. A step that never answered
  // must not claim delivery, even though the fixture later proves that this one press arrived.
  assert.equal(
    unknown.steps[0]?.dispatched,
    null,
    JSON.stringify(unknown.steps[0]),
  );
  assert.equal(unknown.observationId, null);
  await eventually(
    h.readState,
    (state) => state.events.some((event) => event.name === "slow_pressed"),
    "unknown action eventually delivered",
    10000,
  );
  assert.equal((await h.readState()).count, 0);
  const unknownReplay = await h.call(a, "mcu_rust_batch", {
    observation_id: unknownObservation.observationId,
    steps: [press()],
  });
  assert.match(resultText(unknownReplay), /stale_observation/);

  const invalidObservation = await h.observe(a);
  let invalidRefusal = "";
  try {
    const invalid = await h.call(a, "mcu_rust_workflow", {
      observation_id: invalidObservation.observationId,
      steps: [{ kind: "browser", script: "not supported" }],
    });
    assert.equal(invalid.isError, true);
    invalidRefusal = resultText(invalid);
  } catch (error) {
    invalidRefusal = String(error);
    assert.match(invalidRefusal, /invalid|unknown variant|browser/i);
  }
  assert.ok(invalidRefusal);
  h.scenarios.push({
    scenario: "unsupported step refused before dispatch",
    refusal: invalidRefusal,
  });
  const stillUsable = h.json<Report>(
    await h.call(a, "mcu_rust_batch", {
      observation_id: invalidObservation.observationId,
      steps: [press()],
    }),
  );
  assert.equal(
    stillUsable.status,
    "completed",
    "unsupported schema rejected before consuming authority",
  );
  await remoteScenarios(h);
} catch (error) {
  failure = error;
} finally {
  await h.close(failure);
}
if (failure) throw failure;
console.log(`rust workflows passed: ${h.artifact}`);
