// Retained workflows through the Rust MCP process and a real AX fixture. VM only.
// report.json, compiled sources and request reports are the repeatable verification artifacts.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  chmod,
  mkdir,
  readFile,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { resolve } from "node:path";
import {
  eventually,
  resultText,
  type ToolResponse,
} from "./rust-action-settle-helpers.js";
import { lateSavedWorkflowScenarios } from "./rust-saved-workflow-late.js";
import { harness } from "./rust-workflows-harness.js";

type Json = Record<string, unknown>;
function object(value: unknown): Json {
  assert.ok(value && typeof value === "object" && !Array.isArray(value));
  return value as Json;
}
function decode(
  response: ToolResponse & { structuredContent?: unknown },
): Json {
  const value = response.structuredContent ?? JSON.parse(resultText(response));
  const output = object(value);
  return output.data && typeof output.data === "object"
    ? object(output.data)
    : output;
}
const h = await harness({
  suite: "rust-saved-workflows",
  fixtureSource: "e2e/WorkflowCaptionFixture.swift",
});
const workflowDir = resolve(h.privateDir, "saved");
await mkdir(workflowDir, { mode: 0o700 });
await chmod(workflowDir, 0o700);
// The probe routes retained public tools only under this explicit full profile.
const a = await h.connect("saved-a", {
  MACOS_COMPUTER_USE_WORKFLOW_DIR: workflowDir,
  MACOS_COMPUTER_USE_TOOL_PROFILE: "full",
});
const b = await h.connect("saved-b", {
  MACOS_COMPUTER_USE_WORKFLOW_DIR: workflowDir,
  MACOS_COMPUTER_USE_TOOL_PROFILE: "full",
});
async function workflow(action: string, args: Json = {}) {
  const response = await h.call(a, "macos_workflow", { action, ...args });
  h.scenarios.push({ action, args, result: resultText(response) });
  return response;
}
async function success(action: string, args: Json = {}) {
  const result = await workflow(action, args);
  assert.notEqual(result.isError, true, resultText(result));
  return decode(result);
}
async function refuse(action: string, args: Json, code: string) {
  const result = await workflow(action, args);
  assert.equal(result.isError, true);
  assert.match(resultText(result), new RegExp(code));
}
async function setName(value: string) {
  const observation = await h.observe(a);
  const row = observation.elements.find(
    (row) => row.identifier === "batch.name",
  );
  assert.ok(row);
  const result = await h.call(a, "mcu_rust_set_value", {
    observation_id: observation.observationId,
    element_id: row.id,
    text: value,
  });
  assert.notEqual(result.isError, true, resultText(result));
  await h.observe(a);
}
async function increment() {
  const observation = await h.observe(a);
  const row = observation.elements.find(
    (row) => row.identifier === "batch.increment",
  );
  assert.ok(row);
  const result = await h.call(a, "mcu_rust_press", {
    observation_id: observation.observationId,
    element_id: row.id,
  });
  assert.notEqual(result.isError, true, resultText(result));
  await h.observe(a);
}
let failure: unknown;
try {
  await refuse("record", { name: "../escape" }, "invalid_workflow_name");
  await refuse("stop", {}, "workflow_not_recording");
  await h.reset();
  await success("record", { name: "recorded", keepValues: false });
  await refuse("record", { name: "another" }, "workflow_recording_active");
  assert.equal(
    decode(await h.call(b, "macos_workflow", { action: "status" })).recording,
    false,
  );
  await setName("Recorded private input");
  await increment();
  await refuse("run", { name: "recorded" }, "workflow_recording_active");
  const stopped = await success("stop");
  assert.equal(stopped.steps, 2);
  const path = resolve(workflowDir, "recorded.workflow.js");
  const source = await readFile(path, "utf8");
  assert.equal((await stat(path)).mode & 0o777, 0o600);
  assert.equal((await stat(workflowDir)).mode & 0o777, 0o700);
  assert.doesNotMatch(source, /Recorded private input/);
  assert.doesNotMatch(source, /"(?:elementId|observationId)"/);
  const loaded = await success("get", { name: "recorded" });
  assert.equal(
    loaded.hash,
    createHash("sha256").update(source).digest("hex").slice(0, 32),
  );
  const saved = object(loaded.workflow);
  const params = Object.keys(object(saved.params));
  assert.equal(params.length, 1);
  const param = params[0];
  assert.ok(param);
  await refuse("run", { name: "recorded" }, "parameter_missing");
  await refuse(
    "run",
    { name: "recorded", params: { unknown: "x" } },
    "parameter_unknown",
  );
  await h.reset();
  const replay = await success("run", {
    name: "recorded",
    params: { [param]: "Parameterized replay" },
    stepTimeoutMs: 2000,
  });
  assert.equal(replay.status, "completed", JSON.stringify(replay));
  assert.equal(replay.completedSteps, 2);
  assert.equal((await h.readState()).name, "Parameterized replay");
  assert.equal((await h.readState()).count, 1);
  await h.reset();
  const cached = await success("run", {
    name: "recorded",
    params: { [param]: "Cached replay" },
    stepTimeoutMs: 2000,
  });
  assert.equal(cached.status, "completed");
  assert.ok(
    (cached.steps as Json[]).some(
      (row) => object(row.resolution).cache === "hit",
    ),
  );
  // An expectation failure follows one delivered click and prevents every later action.
  const recordedSteps = saved.steps as Json[];
  const firstPress: Json = {
    ...object(recordedSteps[1]),
    id: 1,
    expect: {
      conditions: [
        {
          kind: "element",
          state: "appears",
          match: {
            role: "AXStaticText",
            value: "This expectation can never match the fixture",
            exact: true,
          },
        },
      ],
      timeoutMs: 200,
    },
  };
  const divergent = {
    ...saved,
    name: "divergent",
    steps: [firstPress, { ...object(recordedSteps[1]), id: 2, expect: null }],
  };
  await writeFile(
    resolve(workflowDir, "divergent.workflow.js"),
    `// reviewed divergence\nexport default ${JSON.stringify(divergent)};\n`,
    { mode: 0o600 },
  );
  await h.reset();
  const divergence = await success("run", {
    name: "divergent",
    params: { [param]: "unused" },
    stepTimeoutMs: 500,
  });
  assert.equal(divergence.status, "diverged");
  assert.equal(divergence.code, "expectation_failed");
  assert.equal(
    (await h.readState()).count,
    1,
    "failed dispatched action must never replay or run the next step",
  );
  assert.ok(object(divergence.observed).elements);
  // A missing target stops before dispatch, with an explicit handoff and no later input.
  const missing = {
    ...divergent,
    name: "missing",
    steps: [
      {
        ...firstPress,
        target: {
          window: object(firstPress.target).window,
          role: "AXButton",
          identifier: "does.not.exist",
          name: "Absent control",
        },
        expect: null,
      },
      { ...object(recordedSteps[1]), id: 2, expect: null },
    ],
  };
  await writeFile(
    resolve(workflowDir, "missing.workflow.js"),
    `// reviewed missing target\nexport default ${JSON.stringify(missing)};\n`,
    { mode: 0o600 },
  );
  await h.reset();
  const missingReport = await success("run", {
    name: "missing",
    params: { [param]: "unused" },
    stepTimeoutMs: 250,
  });
  assert.equal(missingReport.code, "target_not_found");
  assert.equal(missingReport.completedSteps, 0);
  assert.equal((await h.readState()).count, 0);
  assert.match(String(missingReport.handoff), /Observe the app/);
  await h.reset();
  await success("record", { name: "static-caption" });
  const captionObservation = await h.observe(a);
  const caption = captionObservation.elements.find(
    (row) => row.role === "AXStaticText" && row.text === "Static Caption",
  );
  assert.ok(caption, "the value-only caption is observed");
  assert.ok(
    !caption.identifier && !caption.title && !caption.description,
    "caption identity must come from actual nonsecure static text",
  );
  assert.ok(
    !caption.actions?.includes("AXPress"),
    "a pointer click is required",
  );
  const captionClick = await h.call(a, "mcu_rust_click", {
    observation_id: captionObservation.observationId,
    element_id: caption.id,
  });
  assert.notEqual(captionClick.isError, true, resultText(captionClick));
  await eventually(
    h.readState,
    (state) => state.count === 1,
    "the actual static-caption click reached the fixture",
  );
  await h.observe(a);
  assert.equal((await success("stop")).steps, 1);
  const captionSaved = object(
    (await success("get", { name: "static-caption" })).workflow,
  );
  assert.equal(
    object(object((captionSaved.steps as Json[])[0]).target).nameSource,
    "value",
  );
  await h.reset();
  const captionReplay = await success("run", {
    name: "static-caption",
    stepTimeoutMs: 1000,
  });
  assert.equal(
    captionReplay.status,
    "completed",
    JSON.stringify(captionReplay),
  );
  await eventually(
    h.readState,
    (state) => state.count === 1,
    "the saved semantic caption click replayed once",
  );
  h.scenarios.push({
    scenario: "value-only-static-caption",
    target: caption,
    report: captionReplay,
  });
  // Production launch/window requests stay recordable and use semantic window identity.
  await h.reset();
  const appIdentity = object(object(await h.observe(a)).app).bundleId;
  assert.ok(typeof appIdentity === "string");
  await success("record", { name: "launch-flow" });
  const launched = await h.call(a, "macos_start_app", {
    app: appIdentity,
    placement: "none",
    summary: "Keep the fixture running",
  });
  assert.notEqual(launched.isError, true, resultText(launched));
  assert.equal((await success("stop")).steps, 1);
  const launchedWorkflow = object(
    (await success("get", { name: "launch-flow" })).workflow,
  );
  assert.equal(object((launchedWorkflow.steps as Json[])[0]).do, "launch");
  const launchReplay = await success("run", { name: "launch-flow" });
  assert.equal(launchReplay.status, "completed", JSON.stringify(launchReplay));
  const windowSnapshot = decode(
    await h.call(a, "macos_window", { app: appIdentity, operation: "get" }),
  );
  const window = object((windowSnapshot.windows as Json[])[0]);
  const originalFrame = object(window.frame ?? window.bounds);
  const originalX = Number(originalFrame.x ?? originalFrame.X);
  const originalY = Number(originalFrame.y ?? originalFrame.Y);
  assert.ok(Number.isFinite(originalX) && Number.isFinite(originalY));
  await success("record", { name: "window-flow", keepValues: false });
  await setName("Private recorded document");
  await h.command("workflow_title_from_name", "title_from_name");
  const moved = await h.call(a, "macos_window", {
    app: appIdentity,
    operation: "set_frame",
    windowId: window.windowId,
    x: originalX + 5,
    y: originalY + 5,
  });
  assert.notEqual(moved.isError, true, resultText(moved));
  const windowSource = String((await success("stop")).source);
  assert.doesNotMatch(
    windowSource,
    /Private recorded document/,
    "window titles and generated summaries must be parameterized before rendering",
  );
  const windowWorkflow = object(
    (await success("get", { name: "window-flow" })).workflow,
  );
  const windowSteps = windowWorkflow.steps as Json[];
  const recordedWindow = object(
    windowSteps.find((step) => step.do === "window"),
  );
  assert.equal(
    object(recordedWindow.window).title,
    `{{${Object.keys(object(windowWorkflow.params))[0]}}}`,
  );
  assert.equal(
    object(object(recordedWindow.window).args).windowId,
    undefined,
    "session-local window authorities cannot be saved",
  );
  const beforeWindowReplay = await h.call(a, "macos_window", {
    app: appIdentity,
    operation: "set_frame",
    x: originalX,
    y: originalY,
  });
  assert.notEqual(
    beforeWindowReplay.isError,
    true,
    resultText(beforeWindowReplay),
  );
  await h.reset();
  await h.command("workflow_title_from_name", "title_from_name");
  const windowParameter = Object.keys(object(windowWorkflow.params))[0];
  assert.ok(windowParameter);
  const windowReplay = await success("run", {
    name: "window-flow",
    params: { [windowParameter]: "New replayed document" },
  });
  assert.equal(windowReplay.status, "completed", JSON.stringify(windowReplay));
  await eventually(
    h.readState,
    (state) => object(state).windowTitle === "New replayed document",
    "the fresh window title follows the replayed parameter",
  );
  await eventually(
    h.readState,
    (state) => Math.abs(Number(object(state).windowX) - (originalX + 5)) <= 1,
    "the fixture independently confirms the saved window move",
  );
  const restored = await h.call(a, "macos_window", {
    app: appIdentity,
    operation: "set_frame",
    x: originalX,
    y: originalY,
  });
  assert.notEqual(restored.isError, true, resultText(restored));
  await h.reset();
  h.scenarios.push({
    scenario: "production-launch-and-semantic-window",
    launch: launchReplay,
    window: windowReplay,
  });
  await success("record", { name: "menu-flow" });
  const menuObservation = await h.observe(a);
  const menuResult = await h.call(a, "macos_menu", {
    action: "invoke",
    observationId: menuObservation.observationId,
    path: ["Workflow", "Increment via menu"],
  });
  assert.notEqual(menuResult.isError, true, resultText(menuResult));
  await eventually(
    h.readState,
    (state) => state.count === 1,
    "the production observed menu action reached the fixture",
  );
  await h.observe(a);
  assert.equal((await success("stop")).steps, 1);
  const menuWorkflow = object(
    (await success("get", { name: "menu-flow" })).workflow,
  );
  assert.equal(object((menuWorkflow.steps as Json[])[0]).do, "menu");
  await h.reset();
  const menuReplay = await success("run", { name: "menu-flow" });
  assert.equal(menuReplay.status, "completed", JSON.stringify(menuReplay));
  assert.equal((await h.readState()).count, 1);
  h.scenarios.push({
    scenario: "production-observation-menu",
    report: menuReplay,
  });

  // Edited JSON is parsed, never evaluated; an executable export is rejected before input.
  await writeFile(
    resolve(workflowDir, "executable.workflow.js"),
    "// malicious edit\nexport default (() => { throw new Error('executed'); })();\n",
    { mode: 0o600 },
  );
  await refuse("get", { name: "executable" }, "workflow_invalid");
  await symlink(path, resolve(workflowDir, "linked.workflow.js"));
  await refuse("get", { name: "linked" }, "workflow_storage_unsafe");

  // A secret step is an explicit user handoff even when a caller supplies a value.
  const secret = {
    ...saved,
    name: "secret",
    params: { password: { description: "Secret", secret: true } },
    steps: [
      {
        id: 1,
        do: "set_value",
        app: (saved.apps as string[])[0],
        target: object((saved.steps as Json[])[0]).target,
        secret: true,
        param: "password",
      },
    ],
  };
  await writeFile(
    resolve(workflowDir, "secret.workflow.js"),
    `// reviewed secret\nexport default ${JSON.stringify(secret)};\n`,
    { mode: 0o600 },
  );
  const prior = await h.readState();
  const secretReport = await success("run", {
    name: "secret",
    params: { password: "must-never-dispatch" },
  });
  assert.equal(secretReport.status, "needs_user");
  assert.equal(secretReport.completedSteps, 0);
  assert.equal((await h.readState()).name, prior.name);

  // Full native batch uses initial element ids but revalidates each successor internally.
  await h.reset();
  const initial = await h.observe(a);
  const field = initial.elements.find((row) => row.identifier === "batch.name");
  const button = initial.elements.find(
    (row) => row.identifier === "batch.increment",
  );
  assert.ok(field && button);
  const batch = await h.call(a, "macos_batch", {
    app: String(h.fixture.pid),
    observationId: initial.observationId,
    steps: [
      { type: "set_value", elementId: field.id, text: "Full batch" },
      { type: "wait", ms: 25 },
      { type: "click", elementId: button.id },
      { type: "click", elementId: button.id },
    ],
  });
  assert.notEqual(batch.isError, true, resultText(batch));
  assert.equal(decode(batch).status, "completed", resultText(batch));
  assert.deepEqual(
    (decode(batch).steps as Json[]).map((step) => step.status),
    ["dispatched", "waited", "dispatched", "dispatched"],
  );
  assert.equal((await h.readState()).name, "Full batch");
  assert.equal((await h.readState()).count, 2);
  h.scenarios.push({ scenario: "full-native-batch", result: decode(batch) });
  await h.reset();
  const rejectedObservation = await h.observe(a);
  const rejectedButton = rejectedObservation.elements.find(
    (row) => row.identifier === "batch.increment",
  );
  assert.ok(rejectedButton);
  const declaration = await h.call(a, "macos_batch", {
    app: String(h.fixture.pid),
    observationId: rejectedObservation.observationId,
    steps: [
      { type: "click", elementId: rejectedButton.id },
      { type: "click", elementId: rejectedButton.id, target: "focused" },
    ],
  });
  assert.equal(declaration.isError, true);
  assert.match(resultText(declaration), /invalid_step/);
  assert.equal(
    (await h.readState()).count,
    0,
    "all declarations are checked before the first dispatch",
  );
  const stoppedObservation = await h.observe(a);
  const stoppedButton = stoppedObservation.elements.find(
    (row) => row.identifier === "batch.increment",
  );
  const countLabel = stoppedObservation.elements.find(
    (row) => row.identifier === "batch.count",
  );
  assert.ok(stoppedButton && countLabel);
  const stoppedBatch = await h.call(a, "macos_batch", {
    app: String(h.fixture.pid),
    observationId: stoppedObservation.observationId,
    steps: [
      {
        type: "click",
        elementId: stoppedButton.id,
        expect: { elementId: countLabel.id, value: "Count: 9999", exact: true },
      },
      { type: "click", elementId: stoppedButton.id },
    ],
  });
  assert.equal(stoppedBatch.isError, true);
  const stoppedData = decode(stoppedBatch);
  assert.equal(stoppedData.status, "stopped");
  assert.equal(stoppedData.stoppedAt, 0);
  assert.deepEqual(stoppedData.notExecuted, [1]);
  assert.equal(object(stoppedData.error).code, "expectation_unmet");
  assert.deepEqual(
    (stoppedData.steps as Json[]).map((step) => step.status),
    ["dispatched", "not_executed"],
  );
  assert.equal((await h.readState()).count, 1);
  h.scenarios.push({
    scenario: "batch-expectation-no-replay",
    result: stoppedData,
  });
  await lateSavedWorkflowScenarios({ h, a, workflowDir, saved });

  await success("record", { name: "cancelled" });
  await setName("discard me");
  assert.equal((await success("cancel")).cancelled, true);
  await refuse("get", { name: "cancelled" }, "workflow_not_found");
  assert.equal(
    (await success("delete", { name: "recorded" })).deleted,
    "recorded",
  );
  await refuse("get", { name: "recorded" }, "workflow_not_found");
  await writeFile(resolve(h.artifact, "compiled-recorded.workflow.js"), source);
  await writeFile(
    resolve(h.artifact, "replay.json"),
    `${JSON.stringify({ replay, cached, divergence, missingReport, secretReport }, null, 2)}\n`,
  );
} catch (error) {
  failure = error;
  throw error;
} finally {
  await h.close(failure);
}
