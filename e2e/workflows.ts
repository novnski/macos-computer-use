// Compiled workflows E2E (docs/features/workflows.md): records a session on the fixture through
// the js runtime's cua API and through direct tools, checks the compiled file, changes the
// fixture's layout, labels and identifiers and replays with self-healing, stops at injected
// divergences, and records a demonstration driven by an external process.
// Repeat: bun run build && "$HOME/Library/Application Support/macos-computer-use/e2e-lock.sh" bun e2e/workflows.ts
import assert from "node:assert/strict";
import { readFile, stat, symlink, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { assertUserFocusKept, frontmostApp } from "./focus-guard.js";
import { fixtureBundle, type Json, setup } from "./workflow-harness.js";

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
    const { value } = await h.js(
      main,
      `await cua.workflows.record(${JSON.stringify(name)}, {description: "Fill and save the fixture form"});
var app = await cua.getApp(${JSON.stringify(fixtureBundle)});
var s = await app.getAXState({emit: false, disableDiffing: true});
var id = (pattern) => { const m = s.match(pattern); if (!m) throw new Error("not found " + pattern + "\\n" + s); return Number(m[1]); };
await app.setValue(id(/\\[(\\d+)\\] AXTextField description="Name"/), "Ada Lovelace");
s = await app.getAXState({emit: false, disableDiffing: true});
await app.setValue(id(/\\[(\\d+)\\] AXTextField description="City"/), "London");
s = await app.getAXState({emit: false, disableDiffing: true});
var secureError = "";
try { await app.setValue(id(/\\[(\\d+)\\] AXTextField description="Password"/), "hunter2-secret"); } catch (error) { secureError = String(error); }
s = await app.getAXState({emit: false, disableDiffing: true});
await app.click(id(/\\[(\\d+)\\] AXCheckBox "Subscribe"/));
s = await app.getAXState({emit: false, disableDiffing: true});
await app.click(id(/\\[(\\d+)\\] AXButton "Save"/));
await app.waitFor({kind: "element", state: "appears", match: {role: "AXStaticText", value: "Saved: Ada Lovelace from London", exact: true}}, {emit: false});
var read;
for (let i = 0; i < 4 && !read; i++) { try { read = await app.readText({emit: false}); } catch (error) { if (i === 3) throw error; await new Promise((r) => setTimeout(r, 300)); } }
var archive = read.lines.find((line) => line.text === "Archive");
await app.click(archive.id);
await app.getAXState({emit: false});
var saved = await cua.workflows.stop();
nodeRepl.write(JSON.stringify({result: {saved, secureError}}));`,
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
        const saved = (await eventsSince(before)).find(
          (event) => event.name === "saved",
        );
        assert.equal(saved?.status, `Saved: Healed ${mode} from Zurich`);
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
      Array.isArray(report.observed?.tried),
      JSON.stringify(report.observed),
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

  await h.run(
    "stops as interrupted when the user is using the app",
    async () => {
      await h.reset();
      const before = (await h.readState()).events.length;
      const user = Bun.spawn(
        [resolve(h.dir, "input"), "flags", String(fixturePid), "4000"],
        { stdout: "pipe" },
      );
      await Bun.sleep(400);
      const report = await replay("interrupted", {
        name: "Too Early",
        city: "Busy",
      });
      await user.exited;
      assert.equal(
        report.status,
        "interrupted",
        JSON.stringify(report).slice(0, 1500),
      );
      assert.match(
        report.code,
        /user_interaction_active|user_intervention_requires_observation/,
      );
      assert.equal(report.stoppedAt.id, 1);
      assert.equal(report.completedSteps, 0);
      assert.equal((await h.readState()).values.name, "", "nothing was sent");
      assert.ok(
        !(await eventsSince(before)).some((event) => event.name === "saved"),
      );
      await Bun.sleep(900);
      return { code: report.code, handoff: report.handoff };
    },
  );

  await h.run(
    "records direct tool calls; keepValues:false requires parameters",
    async () => {
      await h.reset();
      const direct = `direct-${stamp}`;
      const started = await h.call(main, "macos_workflow", {
        action: "record",
        name: direct,
        keepValues: false,
      });
      assert.equal(started.ok, true, JSON.stringify(started.error));
      const replayWhileRecording = await h.call(main, "macos_workflow", {
        action: "run",
        name,
      });
      assert.equal(
        replayWhileRecording.error?.code,
        "workflow_recording_active",
      );
      const observe = async () =>
        (await h.call(main, "macos_observe", { app: fixtureBundle })).data;
      let observed = await observe();
      const field = observed.elements.find(
        (row: Json) => row.role === "AXTextField" && row.description === "Name",
      );
      await h.call(main, "macos_set_value", {
        observationId: observed.observationId,
        elementId: field.elementId,
        text: "Direct Tools",
      });
      observed = await observe();
      const button = observed.elements.find(
        (row: Json) => row.role === "AXButton" && row.title === "Save",
      );
      const clicked = await h.call(main, "macos_click", {
        observationId: observed.observationId,
        elementId: button.elementId,
      });
      assert.equal(clicked.ok, true, JSON.stringify(clicked.error));
      await h.until(h.readState, (value) =>
        value.values.status.startsWith("Saved"),
      );
      await observe();
      const stopped = await h.call(main, "macos_workflow", { action: "stop" });
      assert.equal(stopped.ok, true, JSON.stringify(stopped.error));
      assert.equal(stopped.data.steps, 2);
      assert.equal(stopped.data.params.name.default, undefined);
      sources.direct = stopped.data.source;
      const missing = await h.call(main, "macos_workflow", {
        action: "run",
        name: direct,
      });
      assert.equal(missing.error?.code, "parameter_missing");
      await h.reset();
      const run = await h.call(main, "macos_workflow", {
        action: "run",
        name: direct,
        params: { name: "Replayed Directly" },
      });
      assert.equal(run.ok, true, JSON.stringify(run.error));
      assert.equal(
        run.data.status,
        "completed",
        JSON.stringify(run.data).slice(0, 1500),
      );
      assert.equal(
        (await h.readState()).values.status,
        "Saved: Replayed Directly from ",
      );
      return {
        steps: stopped.data.steps,
        report: { status: run.data.status, ms: run.data.durationMs },
      };
    },
  );

  await h.run(
    "storage refuses unsafe names, links, overwrites and non-JSON edits",
    async () => {
      const badName = await h.call(main, "macos_workflow", {
        action: "record",
        name: "../escape",
      });
      assert.equal(badName.error?.code, "invalid_workflow_name");
      const exists = await h.call(main, "macos_workflow", {
        action: "record",
        name,
      });
      assert.equal(exists.error?.code, "workflow_exists");
      await writeFile(
        resolve(h.workflowDir, "edited.workflow.js"),
        "// hand edited\nexport default { steps: [ /* not JSON */ ] };\n",
        { mode: 0o600 },
      );
      const edited = await h.call(main, "macos_workflow", {
        action: "run",
        name: "edited",
      });
      assert.equal(edited.error?.code, "workflow_invalid");
      await symlink(
        resolve(h.workflowDir, `${name}.workflow.js`),
        resolve(h.workflowDir, "linked.workflow.js"),
      );
      const linked = await h.call(main, "macos_workflow", {
        action: "get",
        name: "linked",
      });
      assert.equal(linked.error?.code, "workflow_storage_unsafe");
      const unknown = await h.call(main, "macos_workflow", {
        action: "run",
        name,
        params: { nope: "x" },
      });
      assert.equal(unknown.error?.code, "parameter_unknown");
      const list = await h.call(main, "macos_workflow", { action: "list" });
      assert.ok(
        (list.data.workflows as Json[]).some(
          (item) => item.name === name && item.steps === 6,
        ),
      );
      return {
        codes: [badName, exists, edited, linked, unknown].map(
          (item) => item.error?.code,
        ),
      };
    },
  );

  await h.run(
    "concurrent sessions cannot overwrite a newly saved workflow",
    async () => {
      // Failure inventory: two absent-file checks can both pass; rename must not let the last
      // writer silently replace the winner. A losing save must report workflow_exists and leave
      // the winner's exact bytes intact. Exercise separate MCP server processes and real waits.
      const writers = await Promise.all(
        Array.from({ length: 4 }, (_, i) => h.connect(`workflow-writer-${i}`)),
      );
      const ready = resolve(h.dir, "concurrent-save-ready");
      await writeFile(ready, "ready");
      const rounds: Json[] = [];
      reports.concurrentSaves = rounds;
      try {
        for (let round = 0; round < 8; round++) {
          const collision = `collision-${stamp}-${round}`;
          await Promise.all(
            writers.map(async (writer, index) => {
              const start = await h.call(writer, "macos_workflow", {
                action: "record",
                name: collision,
                description: `writer ${index}`,
              });
              assert.ok(start.ok, start.text);
              const wait = await h.call(writer, "macos_wait", {
                app: fixtureBundle,
                conditions: [{ kind: "file", path: ready, state: "exists" }],
                timeoutMs: 1000,
                observe: false,
              });
              assert.ok(wait.ok, wait.text);
            }),
          );
          const saved = await Promise.all(
            writers.map((writer) =>
              h.call(writer, "macos_workflow", { action: "stop" }),
            ),
          );
          const winners = saved.filter((result) => result.ok);
          rounds.push({
            round,
            winners: winners.length,
            errors: saved
              .filter((result) => !result.ok)
              .map((result) => result.error?.code),
          });
          assert.equal(winners.length, 1, JSON.stringify(rounds.at(-1)));
          assert.ok(
            saved
              .filter((result) => !result.ok)
              .every((result) => result.error?.code === "workflow_exists"),
          );
          const actual = await readFile(
            resolve(h.workflowDir, `${collision}.workflow.js`),
            "utf8",
          );
          assert.equal(
            actual,
            winners[0].data.source,
            "the one successful save owns the exact final bytes",
          );
        }
        return { rounds };
      } finally {
        await Promise.all(writers.map((writer) => writer.close()));
      }
    },
  );

  await h.run(
    "records a human demonstration from AX notifications and clicks",
    async () => {
      await h.reset();
      const demo = `demo-${stamp}`;
      const pending = h.js(
        main,
        `var result = await cua.workflows.demonstrate(${JSON.stringify(fixtureBundle)}, ${JSON.stringify(demo)}, {timeoutMs: 90000});
nodeRepl.write(JSON.stringify({result}));`,
        120000,
      );
      const panel = await h.until(
        async () => (h.input("axwindows", workerPid).windows ?? []) as Json[],
        (rows) =>
          rows.some((row) => row.title === "macOS Computer Use Demonstration"),
        15000,
      );
      assert.ok(
        panel.some((row) => row.title === "macOS Computer Use Demonstration"),
        JSON.stringify(panel),
      );
      // The "user": an external process sets field values through AX and clicks with posted events.
      const typedName = h.input("type", fixturePid, "workflow.name", "Linus");
      await Bun.sleep(400);
      const typedCity = h.input(
        "type",
        fixturePid,
        "workflow.city",
        "Helsinki",
      );
      await Bun.sleep(400);
      const clicked = h.input("press", fixturePid, "workflow.save");
      await h.until(
        h.readState,
        (value) => value.values.status === "Saved: Linus from Helsinki",
      );
      await Bun.sleep(400);
      const secret = h.input(
        "type",
        fixturePid,
        "workflow.password",
        "demo-secret-value",
      );
      await Bun.sleep(2000);
      const done = h.input("press", workerPid, "macos-computer-use.teach.next");
      const { value } = await pending;
      assert.equal(value.state, "done", JSON.stringify(value).slice(0, 2000));
      assert.equal(value.saved, true, JSON.stringify(value).slice(0, 2000));
      sources.demonstration = value.source;
      const text = await readFile(value.path, "utf8");
      assert.ok(
        !text.includes("demo-secret-value"),
        "the secure field's value is never stored",
      );
      const workflow = JSON.parse(
        text
          .slice(text.indexOf("\nexport default ") + 16)
          .trim()
          .replace(/;$/, ""),
      );
      const kinds = (workflow.steps as Json[]).map(
        (step) =>
          `${step.do}:${step.target?.identifier ?? step.target?.text ?? ""}`,
      );
      assert.deepEqual(
        kinds,
        [
          "set_value:workflow.name",
          "set_value:workflow.city",
          "click:workflow.save",
          "set_value:workflow.password",
        ],
        JSON.stringify(workflow.steps).slice(0, 3000),
      );
      assert.equal(workflow.steps[3].secret, true);
      assert.ok(
        JSON.stringify(workflow.steps[2].expect).includes(
          "Saved: {{name}} from {{city}}",
        ),
        JSON.stringify(workflow.steps[2].expect),
      );
      await h.reset();
      const before = (await h.readState()).events.length;
      const { value: report } = await h.js(
        main,
        `nodeRepl.write(JSON.stringify({result: await cua.workflows.run(${JSON.stringify(demo)}, {name: "Ada", city: "Paris"}, {emit: false})}));`,
      );
      reports.demonstration = report;
      assert.equal(
        report.status,
        "needs_user",
        JSON.stringify(report).slice(0, 2000),
      );
      assert.equal(report.stoppedAt.id, 4);
      const saved = (await eventsSince(before)).find(
        (event) => event.name === "saved",
      );
      assert.equal(saved?.status, "Saved: Ada from Paris");
      assert.equal(
        (await h.readState()).values.passwordLength,
        0,
        "replay never types the secret",
      );
      return {
        typedName,
        typedCity,
        clicked,
        secret,
        done,
        steps: kinds,
        replay: { status: report.status, handoff: report.handoff },
      };
    },
  );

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
