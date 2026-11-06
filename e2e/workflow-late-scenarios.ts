// Later workflow E2Es share the same live fixture, sessions and independent oracles.
import assert from "node:assert/strict";
import { readFile, symlink, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import type { Client } from "@modelcontextprotocol/client";
import { cleanupDemonstration } from "./workflow-demo-cleanup.js";
import { fixtureBundle, type Json, type setup } from "./workflow-harness.js";

export async function lateWorkflowScenarios(context: {
  h: Awaited<ReturnType<typeof setup>>;
  main: Client;
  stamp: string;
  name: string;
  reports: Record<string, Json>;
  sources: Record<string, string>;
  fixturePid: number;
  workerPid: number;
  eventsSince: (count: number) => Promise<Json[]>;
}) {
  const {
    h,
    main,
    stamp,
    name,
    reports,
    sources,
    fixturePid,
    workerPid,
    eventsSince,
  } = context;
  async function observeWhenQuiet(client: Client) {
    const deadline = Date.now() + 5_000;
    for (;;) {
      const observed = await h.call(client, "macos_observe", {
        app: fixtureBundle,
      });
      assert.equal(observed.ok, true, JSON.stringify(observed.error));
      const intervention = observed.data.intervention;
      if (!intervention?.requiresRequery) return observed.data;
      const remaining = deadline - Date.now();
      assert.ok(remaining > 0, "external input did not become quiet");
      const quiet = Number(intervention.quietRemainingMs ?? 150);
      const delay = Number.isFinite(quiet) ? Math.max(50, quiet + 25) : 150;
      await Bun.sleep(Math.min(remaining, delay));
    }
  }
  await h.run(
    "records direct tool calls; keepValues:false requires parameters",
    async () => {
      await h.reset();
      const direct = `direct-${stamp}`;
      let recordingMayBeActive = true;
      try {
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
        const observe = () => observeWhenQuiet(main);
        let observed = await observe();
        const field = observed.elements.find(
          (row: Json) =>
            row.role === "AXTextField" && row.description === "Name",
        );
        assert.ok(field, "the fixture's Name field is observed");
        const set = await h.call(main, "macos_set_value", {
          observationId: observed.observationId,
          elementId: field.elementId,
          text: "Direct Tools",
        });
        assert.equal(set.ok, true, JSON.stringify(set.error));
        observed = await observe();
        const button = observed.elements.find(
          (row: Json) => row.role === "AXButton" && row.title === "Save",
        );
        assert.ok(button, "the fixture's Save button is observed");
        const clicked = await h.call(main, "macos_click", {
          observationId: observed.observationId,
          elementId: button.elementId,
        });
        assert.equal(clicked.ok, true, JSON.stringify(clicked.error));
        const savedState = await h.until(h.readState, (value) =>
          value.values.status.startsWith("Saved"),
        );
        assert.ok(
          savedState.values.status.startsWith("Saved"),
          "the fixture received Save",
        );
        await observe();
        const stopped = await h.call(main, "macos_workflow", {
          action: "stop",
        });
        if (stopped.ok) recordingMayBeActive = false;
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
      } finally {
        if (recordingMayBeActive) {
          try {
            const cleanup = await h.call(main, "macos_workflow", {
              action: "cancel",
            });
            if (
              !cleanup.ok &&
              cleanup.error?.code !== "workflow_not_recording"
            ) {
              console.error("direct workflow cleanup refused", cleanup.error);
            }
          } catch (cleanup) {
            console.error("direct workflow cleanup failed", cleanup);
          }
        }
      }
    },
  );

  await h.run(
    "storage refuses unsafe names, links, overwrites and non-JSON edits",
    async () => {
      let unexpectedRecording = false;
      try {
        const badName = await h.call(main, "macos_workflow", {
          action: "record",
          name: "../escape",
        });
        assert.equal(badName.error?.code, "invalid_workflow_name");
        const exists = await h.call(main, "macos_workflow", {
          action: "record",
          name,
        });
        unexpectedRecording = exists.ok;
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
      } finally {
        if (unexpectedRecording) {
          try {
            const cleanup = await h.call(main, "macos_workflow", {
              action: "cancel",
            });
            if (!cleanup.ok)
              console.error(
                "unexpected workflow cleanup refused",
                cleanup.error,
              );
          } catch (cleanup) {
            console.error("unexpected workflow cleanup failed", cleanup);
          }
        }
      }
    },
  );

  await h.run(
    "concurrent sessions cannot overwrite a newly saved workflow",
    async () => {
      // Failure inventory: two absent-file checks can both pass; rename must not let the last
      // writer silently replace the winner. A losing save must report workflow_exists and leave
      // the winner's exact bytes intact. Exercise separate MCP server processes and real waits.
      // The previous scenario may deliberately inject user input. A fresh passive read waits for
      // the monitor's own quiet indication before any writer starts; no action is replayed.
      await observeWhenQuiet(main);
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
        await Promise.all(
          writers.map((writer) =>
            h
              .call(writer, "macos_workflow", { action: "cancel" })
              .catch(() => {}),
          ),
        );
        await Promise.all(writers.map((writer) => writer.close()));
      }
    },
  );

  await h.run(
    "records a human demonstration from AX notifications and clicks",
    async () => {
      await h.reset();
      const demo = `demo-${stamp}`;
      const panelTitle = "macOS Computer Use Teach";
      const initialAx = h.input("axwindows", workerPid);
      const initialWindows = (initialAx.windows ?? []) as Json[];
      assert.ok(
        !initialWindows.some((row) => row.title === panelTitle),
        "a prior teach panel is still present",
      );
      const evidence: Record<string, unknown> = { workerPid, initialAx };
      let hasPrimaryError = false;
      let primaryError: unknown;
      const cleanupFailures: unknown[] = [];
      let details: Record<string, unknown> | undefined;
      let terminal: { ok: boolean; detail?: string } | undefined;
      const pending = h.js(
        main,
        `var result = await cua.workflows.demonstrate(${JSON.stringify(fixtureBundle)}, ${JSON.stringify(demo)}, {timeoutMs: 90000});
nodeRepl.write(JSON.stringify({result}));`,
        120000,
      );
      // Observe rejection immediately, even if a panel assertion fails first.
      const settled = pending.then(
        (value) => {
          terminal = { ok: true };
          return { ok: true as const, value };
        },
        (error: unknown) => {
          terminal = { ok: false, detail: String(error) };
          return { ok: false as const, error };
        },
      );
      try {
        const panel = await h.until(
          async () => ({ ax: h.input("axwindows", workerPid), terminal }),
          (value) =>
            (value.ax.windows ?? []).some(
              (row: Json) => row.title === panelTitle,
            ) || value.terminal !== undefined,
          15000,
        );
        evidence.panel = panel;
        evidence.cgWindows = h.input("windows", workerPid).windows ?? [];
        assert.equal(
          panel.ax.axStatus,
          0,
          `worker AXWindows read failed: ${JSON.stringify(panel.ax)}`,
        );
        assert.ok(
          (panel.ax.windows ?? []).some(
            (row: Json) => row.title === panelTitle,
          ),
          `demonstration panel unavailable: ${JSON.stringify(panel)}`,
        );
        const doneControl = await h.until(
          async () =>
            h.input("frame", workerPid, "macos-computer-use.teach.next"),
          (value) => value.found === true || terminal !== undefined,
          5000,
        );
        evidence.doneControl = doneControl;
        assert.equal(
          doneControl.found,
          true,
          "demonstration Done control is not visible to AX",
        );
        // The "user": an external process sets field values through AX and clicks with posted events.
        const typedName = h.input("type", fixturePid, "workflow.name", "Linus");
        assert.equal(typedName.typed, true, JSON.stringify(typedName));
        await Bun.sleep(400);
        const typedCity = h.input(
          "type",
          fixturePid,
          "workflow.city",
          "Helsinki",
        );
        assert.equal(typedCity.typed, true, JSON.stringify(typedCity));
        await Bun.sleep(400);
        const clicked = h.input("press", fixturePid, "workflow.save");
        assert.equal(clicked.clicked, true, JSON.stringify(clicked));
        const fixtureSaved = await h.until(
          h.readState,
          (value) => value.values.status === "Saved: Linus from Helsinki",
        );
        assert.equal(fixtureSaved.values.status, "Saved: Linus from Helsinki");
        await Bun.sleep(400);
        const secret = h.input(
          "type",
          fixturePid,
          "workflow.password",
          "demo-secret-value",
        );
        assert.equal(secret.typed, true, JSON.stringify(secret));
        await Bun.sleep(2000);
        const done = h.input(
          "press",
          workerPid,
          "macos-computer-use.teach.next",
        );
        assert.equal(done.clicked, true, JSON.stringify(done));
        const completion = await settled;
        if (!completion.ok) throw completion.error;
        const { value } = completion.value;
        // Written before any later assertion, so a replay failure still shows these counts.
        evidence.seenEvents = value.events;
        evidence.mergedSecretEdits = value.mergedSecretEdits;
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
        details = {
          typedName,
          typedCity,
          clicked,
          secret,
          done,
          steps: kinds,
          // Keeps a repeated secure notification visible; counts only, never a value.
          seenEvents: value.events,
          mergedSecretEdits: value.mergedSecretEdits,
          replay: { status: report.status, handoff: report.handoff },
        };
      } catch (error) {
        hasPrimaryError = true;
        primaryError = error;
        evidence.primaryError = String(error);
      } finally {
        try {
          cleanupFailures.push(
            ...(await cleanupDemonstration({
              h,
              main,
              workerPid,
              panelTitle,
              terminal,
              settled,
              evidence,
            })),
          );
        } catch (error) {
          cleanupFailures.push(error);
        }
      }
      if (hasPrimaryError && cleanupFailures.length > 0) {
        throw new AggregateError(
          [primaryError, ...cleanupFailures],
          `Demonstration failed: ${String(primaryError)}; cleanup also failed: ${cleanupFailures.map(String).join("; ")}`,
        );
      }
      if (hasPrimaryError) throw primaryError;
      if (cleanupFailures.length > 0) {
        throw new AggregateError(
          cleanupFailures,
          `Demonstration cleanup was not confirmed: ${cleanupFailures.map(String).join("; ")}`,
        );
      }
      if (!details) throw new Error("Demonstration produced no result");
      return details;
    },
  );
}
