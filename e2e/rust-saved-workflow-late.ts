// VM-only: typed late AX presses never become replayable recording or workflow progress.
import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import type { Client } from "@modelcontextprotocol/client";
import {
  eventually,
  resultText,
  type ToolResponse,
} from "./rust-action-settle-helpers.js";
import type { harness } from "./rust-workflows-harness.js";

// The MCP envelopes are dynamic and are checked below before use.
// biome-ignore lint/suspicious/noExplicitAny: workflow results are heterogeneous JSON.
type Json = any;
function decode(
  response: ToolResponse & { structuredContent?: unknown },
): Json {
  const body = response.structuredContent ?? JSON.parse(resultText(response));
  return (body as Json).data ?? body;
}

export async function lateSavedWorkflowScenarios(context: {
  h: Awaited<ReturnType<typeof harness>>;
  a: Client;
  b: Client;
  workflowDir: string;
  saved: Record<string, unknown>;
}) {
  const { h, a, b, workflowDir, saved } = context;
  let recording = false;
  const receipts: Json[] = [];
  async function receipt(phase: string, value: unknown) {
    receipts.push({ phase, value });
    await writeFile(
      resolve(h.artifact, "late-workflow-consumers.json"),
      JSON.stringify(receipts, null, 2) + "\n",
    );
  }
  const call = (name: string, args: Record<string, unknown> = {}) =>
    h.call(a, name, args);
  async function workflow(action: string, args: Record<string, unknown> = {}) {
    const result = await call("macos_workflow", { action, ...args });
    return result;
  }
  async function start(name: string) {
    const result = await workflow("record", { name });
    assert.notEqual(result.isError, true, resultText(result));
    recording = true;
  }
  async function rawButton(identifier: string) {
    const observation = await h.observe(a);
    const row = observation.elements.find(
      (item) => item.identifier === identifier,
    );
    assert.ok(row, `missing ${identifier}`);
    const response = await call("mcu_rust_press", {
      observation_id: observation.observationId,
      element_id: row.id,
    });
    assert.notEqual(response.isError, true, resultText(response));
    return decode(response);
  }
  async function contractDialog() {
    const observation = await h.observe(a);
    const row = observation.elements.find(
      (item) => item.identifier === "batch.dialog-press",
    );
    assert.ok(row);
    const response = await call("macos_click", {
      observationId: observation.observationId,
      elementId: row.id,
    });
    assert.notEqual(response.isError, true, resultText(response));
    return decode(response);
  }
  async function dismiss() {
    // The original press is never repeated. This is a distinct action on a fresh explicit look.
    const before = await h.readState();
    const prior = before.events.filter(
      (event) => event.name === "dialog_press_returned",
    ).length;
    await rawButton("batch.dismiss-dialog");
    const state = await eventually(
      h.readState,
      (value) =>
        !(value as Json).dialogOpen &&
        value.events.filter((event) => event.name === "dialog_press_returned")
          .length ===
          prior + 1,
      "late fixture dialog dismissed",
    );
    return state;
  }
  const count = (
    state: Awaited<ReturnType<typeof h.readState>>,
    name: string,
  ) => state.events.filter((event) => event.name === name).length;
  function assertLate(value: Json, raw: boolean) {
    assert.equal(value.dispatched, true);
    assert.deepEqual(value.lateAction, { action: "AXPress", axError: -25204 });
    // The responsive fixture supplies a real successor; the recorder and workflow must still stop.
    assert.equal(typeof value.observationId, "string", JSON.stringify(value));
    assert.ok(
      (value.elements as Json[]).some((row) =>
        raw
          ? row.identifier === "batch.dismiss-dialog"
          : typeof row === "string" &&
            row.includes('AXButton "Dismiss dialog"'),
      ),
      JSON.stringify(value),
    );
  }

  try {
    await h.reset();
    const first = await h.readState();
    await start("late-raw-only");
    const raw = await rawButton("batch.dialog-press");
    await receipt("raw-late-response", raw);
    assertLate(raw, true);
    const empty = await workflow("stop");
    recording = false;
    assert.equal(empty.isError, true);
    assert.match(resultText(empty), /workflow_empty/);
    const absent = await workflow("get", { name: "late-raw-only" });
    assert.equal(absent.isError, true);
    assert.match(resultText(absent), /workflow_not_found/);
    const rawState = await h.readState();
    assert.equal(
      count(rawState, "dialog_opened"),
      count(first, "dialog_opened") + 1,
    );
    await dismiss();

    await h.reset();
    const beforeContract = await h.readState();
    await start("late-contract-after-valid");
    await rawButton("batch.increment");
    const late = await contractDialog();
    await receipt("contract-late-response", late);
    assertLate(late, false);
    assert.equal(late.outcome, "unknown");
    assert.equal(late.replay, false);
    const stop = await workflow("stop");
    recording = false;
    assert.notEqual(stop.isError, true, resultText(stop));
    const stopped = decode(stop);
    assert.equal(stopped.steps, 1);
    const source = await readFile(
      resolve(workflowDir, "late-contract-after-valid.workflow.js"),
      "utf8",
    );
    const compiled = JSON.parse(
      source
        .slice(source.indexOf("\nexport default ") + 16)
        .trim()
        .replace(/;$/, ""),
    );
    assert.equal(compiled.steps.length, 1);
    assert.equal(compiled.steps[0].target.identifier, "batch.increment");
    assert.ok(
      (compiled.notes as string[]).some((note) =>
        /uncertain.*not compiled/i.test(note),
      ),
    );
    const contractState = await h.readState();
    assert.equal(
      count(contractState, "dialog_opened"),
      count(beforeContract, "dialog_opened") + 1,
    );
    assert.equal(contractState.count, 1);
    await dismiss();

    await h.reset();
    const beforeReplay = await h.readState();
    const recorded = (saved.steps as Json[]).find(
      (step) => step.target?.identifier === "batch.increment",
    );
    assert.ok(recorded);
    const firstStep = {
      ...recorded,
      id: 1,
      target: {
        role: "AXButton",
        name: "Dialog press",
        identifier: "batch.dialog-press",
        window: { title: "Workflow Caption Fixture" },
      },
    };
    const secondStep = { ...recorded, id: 2 };
    delete firstStep.expect;
    delete firstStep.cache;
    delete secondStep.expect;
    delete secondStep.cache;
    const lateWorkflow = {
      ...saved,
      name: "late-workflow-sentinel",
      params: {},
      steps: [firstStep, secondStep],
    };
    await writeFile(
      resolve(workflowDir, "late-workflow-sentinel.workflow.js"),
      `// VM fixture; data only\nexport default ${JSON.stringify(lateWorkflow, null, 2)};\n`,
      { mode: 0o600 },
    );
    const replayResponse = await workflow("run", {
      name: "late-workflow-sentinel",
      options: { useCache: false, stepTimeoutMs: 1500 },
    });
    assert.notEqual(replayResponse.isError, true, resultText(replayResponse));
    const report = decode(replayResponse);
    await receipt("workflow-replay", { report, fixture: await h.readState() });
    assert.equal(report.status, "uncertain", JSON.stringify(report));
    assert.equal(report.stoppedAt.id, 1);
    assert.equal(report.completedSteps, 0);
    assert.equal(report.observed, null);
    assert.match(String(report.message), /unconfirmed|uncertain|unknown/i);
    assert.match(String(report.handoff), /do not replay/i);
    const during = await h.readState();
    assert.equal(
      count(during, "dialog_opened"),
      count(beforeReplay, "dialog_opened") + 1,
    );
    assert.equal(during.count, 0, "the later increment was never executed");
    const after = await dismiss();
    assert.equal(
      count(after, "dialog_dismissed"),
      count(beforeReplay, "dialog_dismissed") + 1,
    );
    assert.equal(after.count, 0);
    // Both exposed native-sequence press routes must stop even if the late action supplied
    // a complete fresh successor. No later sentinel is run and the internal family is retired.
    for (const firstStep of [
      { kind: "press", identifier: "batch.dialog-press" },
      { kind: "ax_action", identifier: "batch.dialog-press", action: "press" },
    ]) {
      await h.reset();
      const beforeSequence = await h.readState();
      const initial = await h.observe(a);
      const sequence = await h.report(a, "mcu_rust_batch", initial, [
        firstStep,
        { kind: "press", identifier: "batch.increment" },
      ]);
      await receipt("late-native-sequence", {
        firstStep,
        sequence,
        fixture: await h.readState(),
      });
      assert.equal(sequence.status, "uncertain", JSON.stringify(sequence));
      assert.equal(sequence.stoppedAt, 0);
      assert.equal(sequence.steps.length, 1);
      assert.equal(sequence.steps[0].status, "uncertain");
      assert.equal(sequence.steps[0].dispatched, true);
      assert.equal(
        sequence.steps[0].errorCode,
        "accessibility_action_outcome_unknown",
      );
      assert.match(
        String((sequence.steps[0] as Json).message),
        /do not replay/i,
      );
      assert.equal(sequence.observationId, null);
      assert.equal(sequence.requiresObservation, true);
      const duringSequence = await h.readState();
      assert.equal(
        count(duringSequence, "dialog_opened"),
        count(beforeSequence, "dialog_opened") + 1,
      );
      assert.equal(duringSequence.count, 0);
      const afterSequence = await dismiss();
      assert.equal(
        afterSequence.count,
        0,
        "the sequence did not dispatch Increment",
      );
    }

    // A fully completed batch with a confirmed change must not invent a new gate for another session.
    await h.reset();
    await h.observe(b);
    let fresh = await h.observe(a);
    let increment = fresh.elements.find(
      (item) => item.identifier === "batch.increment",
    );
    assert.ok(increment);
    const completed = await call("macos_batch", {
      app: String(h.fixture.pid),
      observationId: fresh.observationId,
      steps: [{ type: "click", elementId: increment.id }],
    });
    assert.notEqual(completed.isError, true, resultText(completed));
    const completedData = decode(completed);
    assert.equal(completedData.status, "completed");
    assert.equal(completedData.steps[0].effect.kind, "changed");
    assert.equal(completedData.requiresObservation, true);
    const allowed = await h.call(b, "macos_menu", {
      action: "invoke",
      app: String(h.fixture.pid),
      path: ["Workflow", "Increment via menu"],
    });
    assert.notEqual(allowed.isError, true, resultText(allowed));
    assert.equal((await h.readState()).count, 2);
    await receipt("confirmed-batch-other-session", {
      completed: completedData,
      menu: decode(allowed),
    });

    // A stopped batch after a dispatched step does require a new public look per session.
    await h.reset();
    await h.observe(b);
    fresh = await h.observe(a);
    increment = fresh.elements.find(
      (item) => item.identifier === "batch.increment",
    );
    assert.ok(increment);
    const stoppedBatch = await call("macos_batch", {
      app: String(h.fixture.pid),
      observationId: fresh.observationId,
      steps: [
        {
          type: "click",
          elementId: increment.id,
          expect: { window: { title: "Never shown" }, timeoutMs: 0 },
        },
      ],
    });
    assert.equal(stoppedBatch.isError, true, resultText(stoppedBatch));
    assert.equal(decode(stoppedBatch).status, "stopped");
    const blocked = await h.call(b, "macos_menu", {
      action: "invoke",
      app: String(h.fixture.pid),
      path: ["Workflow", "Increment via menu"],
    });
    assert.equal(blocked.isError, true);
    assert.match(resultText(blocked), /observation_required/);
    assert.equal((await h.readState()).count, 1);
    await h.observe(b);
    const recovered = await h.call(b, "macos_menu", {
      action: "invoke",
      app: String(h.fixture.pid),
      path: ["Workflow", "Increment via menu"],
    });
    assert.notEqual(recovered.isError, true, resultText(recovered));
    assert.equal((await h.readState()).count, 2);
    await receipt("stopped-batch-other-session", {
      stopped: decode(stoppedBatch),
      blocked: resultText(blocked),
      recovered: decode(recovered),
    });

    await receipt("final-fixture-and-compiled", {
      beforeReplay,
      during,
      after,
      compiled,
    });
    h.scenarios.push({
      scenario: "late-workflow-consumers",
      report,
      fixture: after,
    });
  } finally {
    if (recording) await workflow("cancel").catch(() => {});
    const state = await h.readState().catch(() => ({}) as Json);
    if ((state as Json).dialogOpen)
      await h.command("workflow_close_dialog", "dialog_cleanup");
  }
}
