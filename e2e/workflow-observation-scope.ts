import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import type { Client } from "@modelcontextprotocol/client";
import { fixtureBundle, type Json, type setup } from "./workflow-harness.js";

export async function workflowObservationScope(context: {
  h: Awaited<ReturnType<typeof setup>>;
  main: Client;
  stamp: string;
}) {
  const { h, main, stamp } = context;
  await h.run(
    "recording compares duplicate labels once and ignores later unrelated reads",
    async () => {
      await h.layout("duplicate_labels");
      await h.reset();
      const scopeName = `observation-scope-${stamp}`;
      let recordingMayBeActive = true;
      try {
        await h.js(
          main,
          `await cua.workflows.record(${JSON.stringify(scopeName)});
var scopeApp=await cua.getApp(${JSON.stringify(fixtureBundle)});
var scopeTree=await scopeApp.getAXState({emit:false,disableDiffing:true});
var scopeMatch=scopeTree.match(/\\[(\\d+)\\] @[^ ]+ AXTextField description="Name"/);
if(!scopeMatch) throw Error("scope name target not observed");
await scopeApp.setValue(Number(scopeMatch[1]),"Scope Proof");
await scopeApp.getAXState({emit:false,disableDiffing:true});
nodeRepl.write(JSON.stringify({result:{observed:true}}));`,
        );
        const before = (await h.readState()).events.length;
        await h.command("set_status", "Unrelated later status");
        const changed = await h.until(h.readState, (state) =>
          state.events
            .slice(before)
            .some((event: Json) => event.name === "status_changed"),
        );
        assert.equal(changed.values.name, "Scope Proof");
        assert.equal(changed.values.status, "Unrelated later status");
        const { value: saved } = await h.js(
          main,
          `await scopeApp.getAXState({emit:false,disableDiffing:true});
nodeRepl.write(JSON.stringify({result:await cua.workflows.stop()}));`,
        );
        recordingMayBeActive = false;
        const source = await readFile(saved.path, "utf8");
        const workflow = JSON.parse(
          source
            .slice(source.indexOf("\nexport default ") + 16)
            .trim()
            .replace(/;$/, ""),
        );
        assert.equal(workflow.steps.length, 1);
        assert.deepEqual(workflow.steps[0].expect.target, {
          value: "{{name}}",
        });
        const expectation = JSON.stringify(workflow.steps[0].expect);
        assert.ok(!expectation.includes("Unrelated later status"), expectation);
        assert.ok(
          !(workflow.steps[0].expect.conditions ?? []).some(
            (condition: Json) => condition.match?.value === "Name",
          ),
          expectation,
        );
        return { path: saved.path, expectation, fixture: changed.values };
      } finally {
        if (recordingMayBeActive) {
          try {
            const cleanup = await h.call(main, "macos_workflow", {
              action: "cancel",
            });
            if (!cleanup.ok)
              console.error(
                "observation-scope recording cleanup refused",
                cleanup.error,
              );
          } catch (error) {
            console.error("observation-scope recording cleanup failed", error);
          }
        }
      }
    },
  );
}
