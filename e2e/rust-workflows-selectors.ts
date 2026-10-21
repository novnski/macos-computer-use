import assert from "node:assert/strict";
import type { Client } from "@modelcontextprotocol/client";
import type { harness } from "./rust-workflows-harness.js";

export async function selectorScenarios(
  h: Awaited<ReturnType<typeof harness>>,
  client: Client,
) {
  await h.reset();
  await h.command("workflow_duplicate", "workflow_duplicate");
  const complete = await h.observe(client);
  assert.equal(complete.truncated, false);
  const matches = complete.elements
    .map((row, index) => ({ row, index }))
    .filter(({ row }) => row.identifier === "batch.increment");
  assert.equal(matches.length, 2, "fixture exposes two distinct AX controls");
  const limit = matches[1]?.index;
  assert.ok(limit);
  const partial = await h.observe(client, { limit });
  assert.equal(partial.truncated, true);
  assert.equal(
    partial.elements.filter((row) => row.identifier === "batch.increment")
      .length,
    1,
    "the omitted duplicate makes a partial selector look unique",
  );
  const action = { kind: "press", identifier: "batch.increment" };
  const incomplete = await h.report(client, "mcu_rust_batch", partial, [
    action,
  ]);
  assert.equal(incomplete.status, "diverged");
  assert.equal(incomplete.stoppedAt, 0);
  assert.equal(incomplete.steps[0]?.dispatched, false);
  assert.equal(incomplete.steps[0]?.errorCode, "invalid_step");
  assert.equal(incomplete.observationId, null);
  assert.equal((await h.readState()).count, 0);
  const ambiguous = await h.report(
    client,
    "mcu_rust_workflow",
    await h.observe(client),
    [action],
  );
  assert.equal(ambiguous.status, "diverged");
  assert.equal(ambiguous.steps[0]?.dispatched, false);
  assert.equal((await h.readState()).count, 0);
  const wait = h.json<{ met: boolean; observationId: string | null }>(
    await h.call(client, "mcu_rust_wait", {
      app: String(h.fixture.pid),
      condition: { kind: "element_exists", identifier: "batch.increment" },
      timeout_ms: 100,
    }),
  );
  assert.equal(
    wait.met,
    false,
    "an ambiguous existence wait grants no authority",
  );
  assert.equal(wait.observationId, null);
  h.scenarios.push({ scenario: "incomplete and ambiguous selectors", wait });

  await h.reset();
  await h.command("workflow_growing", "workflow_growing");
  const baseline = await h.observe(client);
  assert.equal(baseline.truncated, false);
  const tight = await h.observe(client, {
    limit: baseline.elements.length + 1,
  });
  assert.equal(
    tight.truncated,
    false,
    "the starting selector tree is complete",
  );
  const grown = await h.report(client, "mcu_rust_workflow", tight, [
    { kind: "press", identifier: "batch.workflow-grow" },
  ]);
  assert.equal(grown.status, "uncertain");
  assert.equal(grown.stoppedAt, 0);
  assert.equal(grown.steps[0]?.dispatched, true);
  assert.equal(grown.steps[0]?.errorCode, "successor_read_incomplete");
  assert.equal(grown.observationId, null);
  assert.equal(grown.requiresObservation, true);
  assert.equal((await h.readState()).panelOpen, true);
  assert.equal((await h.readState()).count, 1);
  h.scenarios.push({ scenario: "final truncated successor retires authority" });
}
