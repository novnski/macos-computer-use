// Compiled workflows E2E (docs/features/workflows.md): records a session on the fixture through
// the js runtime's cua API and through direct tools, checks the compiled file, changes the
// fixture's layout, labels and identifiers and replays with self-healing, stops at injected
// divergences, and records a demonstration driven by an external process.
// Repeat: bun run build && "$HOME/Library/Application Support/macos-computer-use/e2e-lock.sh" bun e2e/workflows.ts
import assert from "node:assert/strict";
import { readFile, stat, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { assertUserFocusKept, frontmostApp } from "./focus-guard.js";
import { workflowAmbiguousWindows } from "./workflow-ambiguous-windows.js";
import { fixtureBundle, type Json, setup } from "./workflow-harness.js";
import { workflowInterruption } from "./workflow-interruption.js";
import { lateWorkflowScenarios } from "./workflow-late-scenarios.js";
import { workflowObservationScope } from "./workflow-observation-scope.js";
import { workflowTargetDifference } from "./workflow-target-difference.js";

const h = await setup("workflows");
const userFront = frontmostApp();
const stamp = Date.now().toString(36);
const name = `form-${stamp}`;
const reports: Record<string, Json> = {};
const sources: Record<string, string> = {};
const timings: Record<string, number> = {};

const main = await h.connect("workflows-e2e");
const permissions = await h.call(main, "macos_permissions");
const workerPid = Number(permissions.data.pid);
const fixturePid = await h.launchFixture();
if (!permissions.data.accessibility) {
  h.cases.push({
    name: "accessibility",
    status: "blocked",
    ms: 0,
    details: { blocked: "Accessibility is not granted to the test worker" },
  });
  await h.finish();
}

/** One replay through the js runtime; the report is the cell's result. */
async function replay(
  label: string,
  params: Record<string, string>,
  options: Record<string, unknown> = {},
) {
  const started = Date.now();
  const { value } = await h.js(
    main,
    `nodeRepl.write(JSON.stringify({result: await cua.workflows.run(${JSON.stringify(name)}, ${JSON.stringify(params)}, ${JSON.stringify({ emit: false, ...options })})}));`,
    180000,
  );
  reports[label] = value;
  timings[label] = Date.now() - started;
  return value as Json;
}
const strategies = (report: Json) =>
  Object.fromEntries(
    (report.steps as Json[])
      .filter((step) => step.resolution)
      .map((step) => [
        step.id,
        `${step.resolution.strategy}/${step.resolution.cache}`,
      ]),
  );
const eventsSince = async (count: number) =>
  (await h.readState()).events.slice(count) as Json[];

try {
  await h.run("record a session through cua.workflows", async () => {
    await h.reset();
    const eventStart = (await h.readState()).events.length;
    const { value } = await h
      .js(
        main,
        `await cua.workflows.record(${JSON.stringify(name)}, {description: "Fill and save the fixture form"});
var app = await cua.getApp(${JSON.stringify(fixtureBundle)});
var s = await app.getAXState({emit: false, disableDiffing: true});
var id = (pattern) => { const m = s.match(pattern); if (!m) throw new Error("not found " + pattern + "\\n" + s); return Number(m[1]); };
await app.setValue(id(/\\[(\\d+)\\] @[^ ]+ AXTextField description="Name"/), "Ada Lovelace");
s = await app.getAXState({emit: false, disableDiffing: true});
await app.setValue(id(/\\[(\\d+)\\] @[^ ]+ AXTextField description="City"/), "London");
s = await app.getAXState({emit: false, disableDiffing: true});
var secureError = "";
try { await app.setValue(id(/\\[(\\d+)\\] @[^ ]+ AXTextField description="Password"/), "hunter2-secret"); } catch (error) { secureError = String(error); }
s = await app.getAXState({emit: false, disableDiffing: true});
await app.click(id(/\\[(\\d+)\\] @[^ ]+ AXCheckBox title="Subscribe"/));
s = await app.getAXState({emit: false, disableDiffing: true});
await app.click(id(/\\[(\\d+)\\] @[^ ]+ AXButton title="Save"/));
await app.waitFor({kind: "element", state: "appears", match: {role: "AXStaticText", value: "Saved: Ada Lovelace from London", exact: true}}, {emit: false});
var read;
for (let i = 0; i < 4 && !read; i++) { try { read = await app.readText({emit: false}); } catch (error) { if (i === 3) throw error; await new Promise((r) => setTimeout(r, 300)); } }
var archive = read.lines.find((line) => line.text === "Archive");
await app.click(archive.id);
await app.getAXState({emit: false});
var saved = await cua.workflows.stop();
nodeRepl.write(JSON.stringify({result: {saved, secureError}}));`,
      )
      .catch(async (error: unknown) => {
        // A failed recording cell must not poison the remaining independent scenarios.
        // Cancel is cleanup; it never replays the possibly dispatched action.
        try {
          const cleanup = await h.call(main, "macos_workflow", {
            action: "cancel",
          });
          if (!cleanup.ok)
            console.error("workflow recording cleanup refused", cleanup.error);
        } catch (cleanup) {
          console.error("workflow recording cleanup failed", cleanup);
        }
        throw error;
      });
    const archived = await h.until(
      h.readState,
      (state) =>
        state.events
          .slice(eventStart)
          .filter((event: Json) => event.name === "archived").length > 0,
    );
    assert.equal(
      archived.values.status,
      "Archived",
      "OCR action reached the fixture",
    );
    assert.equal(
      archived.events
        .slice(eventStart)
        .filter((event: Json) => event.name === "archived").length,
      1,
    );
    // The prior action completed and app.getAXState() read fresh state. The consumed visual
    // ID must not authorize another action after that explicit read.
    const stale = await h.js(
      main,
      `var staleVisual = "";
try { await app.click(archive.id); staleVisual = "unexpected success"; }
catch (error) { staleVisual = String(error); }
nodeRepl.write(JSON.stringify({result:{staleVisual}}));`,
    );
    assert.match(
      String(stale.value.staleVisual),
      /visual_target_not_observed|stale_ref|stale_observation/,
    );
    assert.equal(
      (await h.readState()).events
        .slice(eventStart)
        .filter((event: Json) => event.name === "archived").length,
      1,
      "stale visual ID sent no second click",
    );
    const saved = value.saved as Json;
    sources.session = saved.source;
    const file = await stat(saved.path);
    const directory = await stat(h.workflowDir);
    const text = await readFile(saved.path, "utf8");
    assert.equal(file.mode & 0o777, 0o600, "workflow file is 0600");
    assert.equal(directory.mode & 0o777, 0o700, "workflow directory is 0700");
    assert.match(value.secureError, /secure_field/);
    assert.ok(!text.includes("hunter2"), "secure input is never stored");
    assert.ok(
      !/"elementId"|"observationId"|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i.test(
        text,
      ),
      "no element or observation ids",
    );
    const workflow = JSON.parse(
      text
        .slice(text.indexOf("\nexport default ") + 16)
        .trim()
        .replace(/;$/, ""),
    );
    const steps = workflow.steps as Json[];
    assert.deepEqual(
      steps.map((step) => step.do),
      ["set_value", "set_value", "click", "click", "wait", "click"],
    );
    assert.deepEqual(Object.keys(workflow.params).sort(), ["city", "name"]);
    assert.equal(workflow.params.name.default, "Ada Lovelace");
    assert.equal(steps[0].value, "{{name}}");
    assert.equal(steps[0].target.identifier, "workflow.name");
    assert.equal(steps[0].target.name, "Name");
    assert.equal(steps[0].target.window.title, "Workflow Fixture");
    assert.ok(steps[0].target.path.length >= 2, "ancestor path recorded");
    assert.deepEqual(steps[0].expect.target, { value: "{{name}}" });
    assert.deepEqual(
      steps[2].expect.target,
      { value: "1" },
      "checkbox expectation is relative to its target",
    );
    const saveExpect = JSON.stringify(steps[3].expect);
    assert.ok(saveExpect.includes("Saved: {{name}} from {{city}}"), saveExpect);
    for (const label of ["Name", "City", "Password", "Workflow Fixture"]) {
      assert.ok(
        !(steps[3].expect?.conditions ?? []).some(
          (condition: Json) =>
            condition.match?.role === "AXStaticText" &&
            condition.match?.value === label,
        ),
        `unchanged label was recorded as appearing: ${label}: ${saveExpect}`,
      );
    }
    assert.equal(steps[5].target.text, "Archive", "OCR text target");
    assert.ok(
      !steps[5].target.role,
      "an AX-less target is text-only, not coordinates",
    );
    assert.ok(JSON.stringify(steps[5].expect).includes("Archived"));
    assert.ok(
      (workflow.notes as string[]).some((note) =>
        note.includes("secure_field"),
      ),
      "the refused secure input is a note",
    );
    return {
      path: saved.path,
      steps: steps.length,
      params: workflow.params,
      unverified: saved.unverifiedSteps,
    };
  });

  await workflowObservationScope({ h, main, stamp });
  await workflowTargetDifference({ h, main, stamp });

  await workflowAmbiguousWindows({ h, main, stamp, fixturePid });

  await h.run(
    "replay with new parameters on the unchanged layout",
    async () => {
      await h.reset();
      const before = (await h.readState()).events.length;
      const report = await replay("normal", {
        name: "Grace Hopper",
        city: "Arlington",
      });
      assert.equal(
        report.status,
        "completed",
        JSON.stringify(report).slice(0, 2000),
      );
      const state = await h.readState();
      assert.equal(state.values.name, "Grace Hopper");
      const saved = (await eventsSince(before)).find(
        (event) => event.name === "saved",
      );
      assert.equal(saved?.status, "Saved: Grace Hopper from Arlington");
      assert.equal(saved?.subscribed, true);
      assert.equal(state.values.status, "Archived");
      assert.equal(state.values.passwordLength, 0);
      assert.deepEqual(report.unverifiedSteps, []);
      // Every replayed action is in the activity timeline with its step's summary, never the value.
      const activity = await h.call(main, "macos_activity", { limit: 60 });
      const lines = ((activity.data.entries ?? []) as Json[]).map((entry) =>
        String(entry.summary ?? ""),
      );
      assert.ok(
        lines.some(
          (line) =>
            line.startsWith('Set text field "Name"') &&
            line.includes("{{name}}"),
        ),
        JSON.stringify(lines.slice(0, 12)),
      );
      assert.ok(
        !lines.some((line) => line.includes("Grace Hopper")),
        "no typed value in the timeline",
      );
      assert.ok(
        (report.steps as Json[]).some((step) => step.effect),
        "step rows report the action effect",
      );
      return {
        strategies: strategies(report),
        ms: report.durationMs,
        timeline: lines.slice(0, 6),
      };
    },
  );

  await h.run("cached resolutions are reused while they validate", async () => {
    await h.reset();
    const report = await replay("cached", {
      name: "Katherine Johnson",
      city: "Hampton",
    });
    assert.equal(
      report.status,
      "completed",
      JSON.stringify(report).slice(0, 2000),
    );
    const hits = (report.steps as Json[]).filter(
      (step) => step.resolution?.cache === "hit",
    );
    assert.equal(hits.length, 5, JSON.stringify(strategies(report)));
    return {
      strategies: strategies(report),
      ms: report.durationMs,
      firstRunMs: reports.normal?.durationMs,
    };
  });

  for (const [mode, expected] of [
    ["relabel", "identifier"],
    ["reid", "role_name"],
    ["path", "ancestor_path"],
  ] as const) {
    await h.run(
      `self-heals after ${mode} (resolves by ${expected})`,
      async () => {
        await h.layout(mode);
        await h.reset();
        const before = (await h.readState()).events.length;
        const report = await replay(mode, {
          name: `Healed ${mode}`,
          city: "Zurich",
        });
        assert.equal(
          report.status,
          "completed",
          JSON.stringify(report).slice(0, 2500),
        );
        const used = strategies(report);
        for (const id of [1, 2, 3, 4])
          assert.equal(used[id], `${expected}/stale`, JSON.stringify(used));
        const events = await eventsSince(before);
        const savedEvents = events.filter((event) => event.name === "saved");
        const archivedEvents = events.filter(
          (event) => event.name === "archived",
        );
        assert.equal(
          savedEvents.length,
          1,
          "Save reached the fixture exactly once",
        );
        assert.equal(
          archivedEvents.length,
          1,
          "Archive reached the fixture exactly once",
        );
        const saved = savedEvents[0];
        assert.equal(saved?.status, `Saved: Healed ${mode} from Zurich`);
        assert.equal((await h.readState()).values.status, "Archived");
        return { strategies: used, ms: report.durationMs };
      },
    );
  }

  await h.run(
    "self-heals through OCR when the control loses its accessibility",
    async () => {
      await h.layout("ocr");
      await h.reset();
      const before = (await h.readState()).events.length;
      const report = await replay(
        "ocr",
        { name: "Seen by OCR", city: "Oslo" },
        { stepTimeoutMs: 1500 },
      );
      assert.equal(
        report.status,
        "completed",
        JSON.stringify(report).slice(0, 2500),
      );
      const used = strategies(report);
      assert.equal(used[4], "ocr/stale", JSON.stringify(used));
      const saved = (await eventsSince(before)).find(
        (event) => event.name === "saved",
      );
      assert.equal(saved?.status, "Saved: Seen by OCR from Oslo");
      return { strategies: used, ms: report.durationMs };
    },
  );

  await h.run(
    "stops at an injected divergence with what was expected and observed",
    async () => {
      await h.layout("fail");
      await h.reset();
      const before = (await h.readState()).events.length;
      const report = await replay("divergence", {
        name: "Diverged",
        city: "Rome",
      });
      assert.equal(report.status, "diverged");
      assert.equal(report.code, "expectation_failed");
      assert.equal(report.stoppedAt.id, 4);
      assert.equal(report.completedSteps, 3);
      assert.ok(
        JSON.stringify(report.expected).includes("Saved: Diverged from Rome"),
        JSON.stringify(report.expected),
      );
      assert.ok(
        JSON.stringify(report.observed).includes("Error: disk full"),
        JSON.stringify(report.observed),
      );
      assert.match(report.handoff, /step 4/);
      const events = await eventsSince(before);
      assert.ok(
        !events.some((event) => event.name === "archived"),
        "no step after the divergence ran",
      );
      return {
        code: report.code,
        stoppedAt: report.stoppedAt,
        observed: report.observed,
        handoff: report.handoff,
      };
    },
  );

  await h.run("stops when the target is gone", async () => {
    await h.layout("missing");
    await h.reset();
    const before = (await h.readState()).events.length;
    const report = await replay(
      "missing",
      { name: "Nobody", city: "Nowhere" },
      { stepTimeoutMs: 1500 },
    );
    assert.equal(report.status, "diverged");
    assert.equal(report.code, "target_not_found");
    assert.equal(report.stoppedAt.id, 4);
    assert.ok(
      Array.isArray(report.observed?.windows),
      JSON.stringify(report.observed),
    );
    assert.ok(report.observed.windows.includes("Workflow Fixture"));
    assert.ok(
      Array.isArray(report.observed?.elements),
      JSON.stringify(report.observed),
    );
    assert.ok(
      report.observed.elements.some((row: Json) => row.role === "AXButton"),
      JSON.stringify(report.observed),
    );
    assert.ok(
      !report.observed.elements.some(
        (row: Json) =>
          row.identifier === "workflow.save" || row.title === "Save",
      ),
    );
    assert.ok(
      !(await eventsSince(before)).some(
        (event) => event.name === "saved" || event.name === "archived",
      ),
    );
    return { code: report.code, observed: report.observed };
  });

  await h.run("refuses to choose between ambiguous targets", async () => {
    await h.layout("duplicate");
    await h.reset();
    const before = (await h.readState()).events.length;
    const report = await replay(
      "ambiguous",
      { name: "Twin", city: "Twinsburg" },
      { stepTimeoutMs: 1500, useCache: false },
    );
    assert.equal(report.status, "diverged");
    assert.equal(
      report.code,
      "target_ambiguous",
      JSON.stringify(report).slice(0, 1500),
    );
    assert.equal(report.stoppedAt.id, 4);
    assert.ok(
      !(await eventsSince(before)).some((event) => event.name === "saved"),
      "nothing was clicked",
    );
    return { code: report.code, message: report.message };
  });

  await h.layout("normal");

  await workflowInterruption({ h, fixturePid, stamp, eventsSince, replay });

  await lateWorkflowScenarios({
    h,
    main,
    stamp,
    name,
    reports,
    sources,
    fixturePid,
    workerPid,
    eventsSince,
  });

  await h.run("the fixture never came to the front", async () => {
    const state = await h.readState();
    assert.equal(state.active, false);
    return assertUserFocusKept(userFront, "workflows");
  });
} catch (error) {
  h.cases.push({
    name: "suite",
    status: "failed",
    ms: 0,
    error:
      error instanceof Error ? (error.stack ?? error.message) : String(error),
  });
} finally {
  await writeFile(
    resolve(h.dir, "reports.json"),
    JSON.stringify(reports, null, 2),
  );
  for (const [key, source] of Object.entries(sources))
    if (source) await writeFile(resolve(h.dir, `${key}.workflow.js`), source);
  await h.finish({
    evidence:
      "Real MCP server, private signed worker daemon and own AppKit fixture. Demonstration input comes from a separate process (AX values and posted clicks), not physical hardware.",
    timings,
    workflowDirectory: h.workflowDir,
  });
}
