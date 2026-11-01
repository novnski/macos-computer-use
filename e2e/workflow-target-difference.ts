import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import type { Client } from "@modelcontextprotocol/client";
import { fixtureBundle, type Json, type setup } from "./workflow-harness.js";

// An action changes its target's title but returns its value to the original state. A matching
// value was already true before input and must not become a fabricated replay expectation.
export async function workflowTargetDifference(context: {
  h: Awaited<ReturnType<typeof setup>>;
  main: Client;
  stamp: string;
}) {
  const { h, main, stamp } = context;
  await h.run(
    "a title-only target change does not invent a value expectation",
    async () => {
      await h.layout("title_only");
      await h.reset();
      const before = await h.readState();
      assert.equal(before.values.titleOnlyTitle, "Change label");
      assert.equal(before.values.titleOnlyValue, 0);
      const name = `title-only-${stamp}`;
      let recordingMayBeActive = true;
      try {
        const { value: saved } = await h.js(
          main,
          `await cua.workflows.record(${JSON.stringify(name)});
var titleOnlyApp=await cua.getApp(${JSON.stringify(fixtureBundle)});
var titleOnlyTree=await titleOnlyApp.getAXState({emit:false,disableDiffing:true});
var titleOnlyMatch=titleOnlyTree.match(/\\[(\\d+)\\] @[^ ]+ AXCheckBox title="Change label"/);
if(!titleOnlyMatch) throw Error("title-only checkbox not observed");
await titleOnlyApp.click(Number(titleOnlyMatch[1]));
await titleOnlyApp.getAXState({emit:false,disableDiffing:true});
nodeRepl.write(JSON.stringify({result:await cua.workflows.stop()}));`,
        );
        recordingMayBeActive = false;
        const after = await h.until(h.readState, (state) =>
          state.events
            .slice(before.events.length)
            .some((event: Json) => event.name === "title_only"),
        );
        const events = after.events
          .slice(before.events.length)
          .filter((event: Json) => event.name === "title_only");
        assert.equal(
          events.length,
          1,
          "the action reached the fixture exactly once",
        );
        assert.equal(after.values.titleOnlyTitle, "Renamed label");
        assert.equal(
          after.values.titleOnlyValue,
          0,
          "fixture value did not change",
        );
        const source = await readFile(saved.path, "utf8");
        const workflow = JSON.parse(
          source
            .slice(source.indexOf("\nexport default ") + 16)
            .trim()
            .replace(/;$/, ""),
        );
        assert.equal(workflow.steps.length, 1);
        assert.equal(
          workflow.steps[0].target.identifier,
          "workflow.title-only",
        );
        const expectation = workflow.steps[0].expect ?? null;
        assert.equal(
          expectation?.target?.value,
          undefined,
          "an unchanged value cannot verify the action",
        );
        if (expectation === null) {
          assert.deepEqual(saved.unverifiedSteps, [1]);
        } else {
          assert.match(
            JSON.stringify(expectation),
            /Renamed label/,
            "any retained expectation must describe the actual title change",
          );
        }
        return {
          path: saved.path,
          event: events[0],
          expectation,
          unverified: saved.unverifiedSteps,
        };
      } finally {
        if (recordingMayBeActive) {
          try {
            const cleanup = await h.call(main, "macos_workflow", {
              action: "cancel",
            });
            if (!cleanup.ok)
              console.error(
                "title-only recording cleanup refused",
                cleanup.error,
              );
          } catch (error) {
            console.error("title-only recording cleanup failed", error);
          }
        }
      }
    },
  );
}
